/**
 * Gemini (Google Antigravity) adapter.
 *
 * Data sources (all read-only; Antigravity owns and writes them):
 *   - ~/.gemini/antigravity/conversation_summaries.db   (SQLite, WAL)
 *       one row per conversation: title / status / not_fully_idle / killed /
 *       parent_conversation_id ... — the strongest "is a turn running" signal.
 *   - ~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl
 *       step log (tens of MB) — only the tail is read, and only when the file
 *       changed since the last poll.
 *
 * State rules (derived from observing real data, see test fixtures):
 *   running  = DB status CASCADE_RUN_STATUS_RUNNING  OR  not_fully_idle = 1
 *              (OR a child/sub-agent conversation is running)
 *   running + app alive + activity within 30 min          -> thinking
 *   not running, last step PLANNER_RESPONSE DONE (answer)  -> done (30 min hold)
 *   not running, last step ERROR / ERROR_MESSAGE           -> error (30 min hold)
 *   last step status WAITING (app-defined CortexStepStatus) -> needs_input
 *   anything else / stale                                  -> idle
 *
 * The DB is opened with node:sqlite (readOnly); when that fails we fall back to
 * `/usr/bin/sqlite3 -readonly -json` with a timeout. If both fail we keep the
 * last good rows (stale-while-error) and degrade to a transcript-only scan.
 */
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { AgentState, RawAgent } from "../types.js";
import type { AdapterResult, ToolAdapter } from "./types.js";

const execFileAsync = promisify(execFile);

const GEMINI_HOME = process.env.GEMINI_HOME || join(homedir(), ".gemini");
const AG_HOME = join(GEMINI_HOME, "antigravity");
const DEFAULT_DB = join(AG_HOME, "conversation_summaries.db");
const DEFAULT_BRAIN = join(AG_HOME, "brain");

const TAIL_BYTES = 256_000;
const TAIL_LINES = 60;
const MAX_AGENTS = 8;
/** done / error stay visible (unacknowledged) this long. */
const HOLD_SEC = 60 * 30;
/** A "running" flag with no activity for this long is a leftover. */
const RUNNING_STALE_SEC = 60 * 30;
/** DB row list is considered fresh while the DB/WAL files are unchanged. */
const ROWS_TTL_MS = 2000;
const PROC_TTL_MS = 3000;
const LOG_EVERY_MS = 60_000;
const ROW_HORIZON_MS = 12 * 60 * 60 * 1000;
const DETAIL_MAX_CHARS = 30;

export type SummaryRow = {
  conversation_id: string;
  title: string;
  preview: string;
  step_count: number;
  last_modified_time: string;
  workspace_uris: string;
  status: string;
  not_fully_idle: number | boolean;
  killed: number | boolean;
  last_user_input_time: string;
  parent_conversation_id: string;
  nesting_depth: number;
};

export type TailInfo = {
  /** Last meaningful step (SYSTEM_MESSAGE / CHECKPOINT skipped). */
  lastKind:
    | "none"
    | "final" // PLANNER_RESPONSE DONE with no tool calls (the answer)
    | "planner_tools" // PLANNER_RESPONSE DONE with tool calls (mid-turn)
    | "tool" // GENERIC / other step done or running
    | "user" // USER_INPUT
    | "error"
    | "canceled"
    | "waiting";
  detail?: string;
};

const logTimes = new Map<string, number>();
/** Log a problem, at most once a minute per distinct message. Never throws. */
function logOnce(msg: string): void {
  const now = Date.now();
  const prev = logTimes.get(msg);
  if (prev !== undefined && now - prev < LOG_EVERY_MS) return;
  logTimes.set(msg, now);
  try {
    console.error(`[gemini] ${msg}`);
  } catch {
    // stderr closed — nothing sensible left to do
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** "2026-12-17 00:10:05.983925+00:00" -> epoch ms (0 when unparseable / zero value). */
export function parseDbTime(value: unknown): number {
  const s = String(value ?? "").trim();
  if (!s || s.startsWith("0001-")) return 0;
  const ms = Date.parse(s.replace(" ", "T"));
  return Number.isFinite(ms) ? ms : 0;
}

const SUMMARY_KEYS = [
  "CommandLine",
  "command",
  "TargetFile",
  "AbsolutePath",
  "file_path",
  "path",
  "Url",
  "url",
  "Query",
  "query",
  "pattern",
  "prompt",
  "Message",
  "description",
] as const;

/** "ツール名: 入力要約" truncated to 30 code points. */
export function summarizeToolCall(name: string, args: unknown): string {
  let obj: Record<string, unknown> = {};
  if (args && typeof args === "object") obj = args as Record<string, unknown>;
  let summary = "";
  for (const key of SUMMARY_KEYS) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) {
      summary = v;
      break;
    }
  }
  if (!summary) {
    for (const v of Object.values(obj)) {
      if (typeof v === "string" && v.trim()) {
        summary = v;
        break;
      }
    }
  }
  // The transcript JSON-encodes string args ("\"foo\""); unwrap one level.
  summary = summary.replace(/^"(.*)"$/s, "$1");
  const clean = summary.replace(/\s+/g, " ").trim();
  const base = clean ? `${name}: ${clean}` : name;
  const chars = [...base];
  if (chars.length <= DETAIL_MAX_CHARS) return base;
  return chars.slice(0, DETAIL_MAX_CHARS - 1).join("") + "…";
}

function lastToolCallSummary(step: Record<string, unknown>): string | undefined {
  const calls = step.tool_calls;
  if (!Array.isArray(calls) || calls.length === 0) return undefined;
  const last = calls[calls.length - 1] as Record<string, unknown> | null;
  if (!last || typeof last !== "object") return undefined;
  const name = String(last.name || "");
  if (!name) return undefined;
  return summarizeToolCall(name, last.args);
}

/** Reduce the tail lines of a transcript.jsonl to what state decisions need. */
export function inferFromTranscriptLines(lines: string[]): TailInfo {
  let info: TailInfo = { lastKind: "none" };
  let plannerDetail: string | undefined;
  for (const line of lines) {
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // partial line at the cut edge / mid-write
    }
    const type = String(obj.type || "");
    const status = String(obj.status || "").toUpperCase();
    // Injected system notices and compaction checkpoints are not turn steps.
    if (type === "SYSTEM_MESSAGE" || type === "CHECKPOINT") continue;

    if (type === "ERROR_MESSAGE") {
      info = { lastKind: "error" };
      continue;
    }
    if (/^WAIT/.test(status)) {
      // CortexStepStatus.WAITING — the hub UI's own "waiting for permission".
      info = { lastKind: "waiting", detail: plannerDetail };
      continue;
    }
    if (status === "ERROR") {
      info = { lastKind: "error" };
      continue;
    }
    if (status === "CANCELED" || status === "CANCELLED") {
      info = { lastKind: "canceled" };
      continue;
    }
    if (type === "USER_INPUT") {
      plannerDetail = undefined;
      info = { lastKind: "user" };
      continue;
    }
    if (type === "PLANNER_RESPONSE") {
      const calls = obj.tool_calls;
      if (Array.isArray(calls) && calls.length > 0) {
        plannerDetail = lastToolCallSummary(obj);
        info = { lastKind: "planner_tools", detail: plannerDetail };
      } else {
        plannerDetail = undefined;
        info = { lastKind: "final" };
      }
      continue;
    }
    info = { lastKind: "tool", detail: plannerDetail };
  }
  return info;
}

export type DecideInput = {
  row: SummaryRow;
  tail: TailInfo | null;
  now: number;
  appAlive: boolean;
  /** Sub-agent / child conversations currently running. */
  busyChildren: number;
  /** Transcript file gained bytes since the previous poll. */
  grew: boolean;
  /** Newest activity time (row.last_modified or transcript mtime), ms. */
  lastActivity: number;
};

export function decideState(input: DecideInput): {
  state: Exclude<AgentState, "empty">;
  detail?: string;
} {
  const { row, tail, now, appAlive, busyChildren, grew, lastActivity } = input;
  const ageSec = Math.max(0, (now - lastActivity) / 1000);
  const killed = Boolean(Number(row.killed));
  if (killed) return { state: "idle" };

  if (tail?.lastKind === "waiting" && ageSec <= HOLD_SEC) {
    return {
      state: "needs_input",
      ...(tail.detail ? { detail: tail.detail } : {}),
    };
  }

  const running =
    Boolean(Number(row.not_fully_idle)) ||
    /RUNNING/i.test(String(row.status || "")) ||
    busyChildren > 0;
  if (running) {
    if (appAlive && ageSec <= RUNNING_STALE_SEC) {
      let detail = tail?.detail;
      if (busyChildren > 0 && !detail) {
        detail =
          busyChildren === 1
            ? "サブエージェント実行中"
            : `サブエージェント ${busyChildren} 件実行中`;
      }
      return { state: "thinking", ...(detail ? { detail } : {}) };
    }
    return { state: "idle" };
  }

  switch (tail?.lastKind) {
    case "final":
      return { state: ageSec <= HOLD_SEC ? "done" : "idle" };
    case "error":
      return { state: ageSec <= HOLD_SEC ? "error" : "idle" };
    case "user":
      // The DB lags a fresh prompt by a moment: a user step with no answer yet.
      return { state: ageSec <= 120 ? "thinking" : "idle" };
    case "planner_tools":
    case "tool":
      // Not running per DB but the log is still being written (DB lag).
      if (grew && appAlive) {
        return { state: "thinking", ...(tail.detail ? { detail: tail.detail } : {}) };
      }
      return { state: "idle" };
    default:
      return { state: "idle" };
  }
}

function titleFor(row: SummaryRow): string {
  const pick = (s: string) => [...s.replace(/\s+/g, " ").trim()].slice(0, 40).join("");
  const fromTitle = pick(row.title || "");
  if (fromTitle) return fromTitle;
  const fromPreview = pick(row.preview || "");
  if (fromPreview) return fromPreview;
  try {
    const uris = JSON.parse(row.workspace_uris || "[]") as unknown;
    if (Array.isArray(uris) && typeof uris[0] === "string") {
      const name = basename(decodeURIComponent(uris[0].replace(/^file:\/\//, "")));
      if (name) return pick(name);
    }
  } catch {
    // workspace_uris is advisory only
  }
  return row.conversation_id.slice(0, 8);
}

// ---------------------------------------------------------------------------
// I/O: process check, DB, transcript tail
// ---------------------------------------------------------------------------

let procCache: { at: number; alive: boolean } | null = null;

async function antigravityAlive(now: number): Promise<boolean> {
  if (procCache && now - procCache.at < PROC_TTL_MS) return procCache.alive;
  let alive = false;
  try {
    const { stdout } = await execFileAsync("pgrep", ["-fl", "Antigravity|antigravity|agy"], {
      timeout: 800,
    });
    alive = /Antigravity(?: IDE)?\.app|language_server.*antigravity|(^|\s|\/)agy(\s|$)/im.test(
      stdout,
    );
  } catch (err) {
    // pgrep exits 1 on "no match" — that is a real answer, not an error.
    const code = (err as { code?: number }).code;
    if (code !== 1) logOnce(`pgrep failed: ${errText(err)}`);
  }
  procCache = { at: now, alive };
  return alive;
}

type RowsCache = { key: string; at: number; rows: SummaryRow[] };
const rowsCaches = new Map<string, RowsCache>();

const COLUMNS =
  "conversation_id,title,preview,step_count,last_modified_time,workspace_uris," +
  "status,not_fully_idle,killed,last_user_input_time,parent_conversation_id,nesting_depth";

function rowsSql(): string {
  const cutoff = new Date(Date.now() - ROW_HORIZON_MS).toISOString().slice(0, 19).replace("T", " ");
  return (
    `SELECT ${COLUMNS} FROM conversation_summaries ` +
    `WHERE last_modified_time > '${cutoff}' OR not_fully_idle = 1 OR status LIKE '%RUNNING%' ` +
    `ORDER BY last_modified_time DESC LIMIT 80`
  );
}

type SqliteMod = {
  DatabaseSync: new (
    path: string,
    opts?: { readOnly?: boolean },
  ) => {
    prepare(sql: string): { all(): unknown[] };
    close(): void;
  };
};

let nodeSqlite: SqliteMod | null | undefined;

async function loadNodeSqlite(): Promise<SqliteMod | null> {
  if (nodeSqlite !== undefined) return nodeSqlite;
  try {
    const spec = "node:sqlite";
    nodeSqlite = (await import(spec)) as SqliteMod;
  } catch (err) {
    nodeSqlite = null;
    logOnce(`node:sqlite unavailable, using sqlite3 CLI: ${errText(err)}`);
  }
  return nodeSqlite;
}

function normalizeRows(raw: unknown[]): SummaryRow[] {
  return raw.map((r) => {
    const o = r as Record<string, unknown>;
    return {
      conversation_id: String(o.conversation_id ?? ""),
      title: String(o.title ?? ""),
      preview: String(o.preview ?? ""),
      step_count: Number(o.step_count ?? 0),
      last_modified_time: String(o.last_modified_time ?? ""),
      workspace_uris: String(o.workspace_uris ?? ""),
      status: String(o.status ?? ""),
      not_fully_idle: Number(o.not_fully_idle ?? 0),
      killed: Number(o.killed ?? 0),
      last_user_input_time: String(o.last_user_input_time ?? ""),
      parent_conversation_id: String(o.parent_conversation_id ?? ""),
      nesting_depth: Number(o.nesting_depth ?? 0),
    };
  });
}

async function queryViaNode(dbPath: string): Promise<SummaryRow[]> {
  const mod = await loadNodeSqlite();
  if (!mod) throw new Error("node:sqlite not available");
  const db = new mod.DatabaseSync(dbPath, { readOnly: true });
  try {
    return normalizeRows(db.prepare(rowsSql()).all());
  } finally {
    try {
      db.close();
    } catch (err) {
      logOnce(`sqlite close failed: ${errText(err)}`);
    }
  }
}

export async function queryViaCli(dbPath: string): Promise<SummaryRow[]> {
  const attempts: string[][] = [["-readonly", "-json", dbPath, rowsSql()]];
  // With no -wal present (Antigravity closed the DB) `-readonly` can fail with
  // "unable to open database file"; an immutable open is safe in exactly that case.
  if (!existsSync(`${dbPath}-wal`)) {
    attempts.push(["-json", `file:${dbPath}?immutable=1`, rowsSql()]);
  }
  let lastErr: unknown = new Error("no sqlite3 attempt ran");
  for (const args of attempts) {
    try {
      const { stdout } = await execFileAsync("/usr/bin/sqlite3", args, {
        timeout: 3000,
        maxBuffer: 16 * 1024 * 1024,
      });
      const text = stdout.trim();
      return normalizeRows(text ? (JSON.parse(text) as unknown[]) : []);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

async function loadRows(dbPath: string): Promise<{ rows: SummaryRow[]; stale: boolean } | null> {
  const prev = rowsCaches.get(dbPath);
  let key = "";
  try {
    const [d, w] = await Promise.all([
      stat(dbPath),
      stat(`${dbPath}-wal`).catch(() => null),
    ]);
    key = `${d.mtimeMs}:${d.size}:${w ? `${w.mtimeMs}:${w.size}` : "-"}`;
  } catch (err) {
    logOnce(`summary DB not readable: ${errText(err)}`);
    return prev ? { rows: prev.rows, stale: true } : null;
  }
  const now = Date.now();
  if (prev && prev.key === key && now - prev.at < ROWS_TTL_MS) {
    return { rows: prev.rows, stale: false };
  }
  let rows: SummaryRow[] | null = null;
  try {
    rows = await queryViaNode(dbPath);
  } catch (err) {
    logOnce(`node:sqlite query failed (${errText(err)}); trying sqlite3 CLI`);
    try {
      rows = await queryViaCli(dbPath);
    } catch (err2) {
      logOnce(`sqlite3 CLI query failed: ${errText(err2)}`);
    }
  }
  if (rows) {
    rowsCaches.set(dbPath, { key, at: now, rows });
    return { rows, stale: false };
  }
  return prev ? { rows: prev.rows, stale: true } : null;
}

async function readTail(file: string): Promise<string> {
  const st = await stat(file);
  const fh = await open(file, "r");
  try {
    const len = Math.min(st.size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, st.size - len);
    const text = buf.toString("utf8");
    if (st.size <= TAIL_BYTES) return text;
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(nl + 1) : text;
  } finally {
    await fh.close();
  }
}

type TailCache = { size: number; mtimeMs: number; info: TailInfo };
const tailCache = new Map<string, TailCache>();
/** Size seen at the previous poll — growth between polls = live. */
const sizeSeen = new Map<string, { size: number; at: number }>();
const GROWTH_WINDOW_MS = 120_000;

/** Test seam. */
export function resetGeminiCaches(): void {
  tailCache.clear();
  sizeSeen.clear();
  rowsCaches.clear();
  procCache = null;
  logTimes.clear();
}

export function isGrowing(file: string, size: number, now = Date.now()): boolean {
  const prev = sizeSeen.get(file);
  sizeSeen.set(file, { size, at: now });
  if (!prev) return false; // first sighting proves nothing
  if (now - prev.at > GROWTH_WINDOW_MS) return false;
  return size > prev.size;
}

async function tailFor(
  file: string,
  now: number,
): Promise<{ info: TailInfo; mtimeMs: number; grew: boolean } | null> {
  let st;
  try {
    st = await stat(file);
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") {
      logOnce(`stat ${file}: ${errText(err)}`);
    }
    return null;
  }
  const grew = isGrowing(file, st.size, now);
  const hit = tailCache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
    return { info: hit.info, mtimeMs: st.mtimeMs, grew };
  }
  try {
    const text = await readTail(file);
    const lines = text.split("\n").filter(Boolean).slice(-TAIL_LINES);
    const info = inferFromTranscriptLines(lines);
    tailCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, info });
    return { info, mtimeMs: st.mtimeMs, grew };
  } catch (err) {
    logOnce(`read ${file}: ${errText(err)}`);
    return null;
  }
}

function transcriptPath(brainDir: string, id: string): string {
  return join(brainDir, id, ".system_generated", "logs", "transcript.jsonl");
}

/** DB unreadable: list conversations from the brain dirs by transcript mtime. */
async function rowsFromBrain(brainDir: string): Promise<SummaryRow[]> {
  let ids: string[];
  try {
    ids = await readdir(brainDir);
  } catch (err) {
    logOnce(`brain dir not readable: ${errText(err)}`);
    return [];
  }
  const found: { id: string; mtime: number }[] = [];
  for (const id of ids) {
    try {
      const st = await stat(transcriptPath(brainDir, id));
      if (Date.now() - st.mtimeMs <= ROW_HORIZON_MS) found.push({ id, mtime: st.mtimeMs });
    } catch {
      // not a conversation dir
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  return found.slice(0, 40).map((f) => ({
    conversation_id: f.id,
    title: "",
    preview: "",
    step_count: 0,
    last_modified_time: new Date(f.mtime).toISOString(),
    workspace_uris: "",
    status: "",
    not_fully_idle: 0,
    killed: 0,
    last_user_input_time: "",
    parent_conversation_id: "",
    nesting_depth: 0,
  }));
}

// ---------------------------------------------------------------------------
// Collect
// ---------------------------------------------------------------------------

export type GeminiCollectOptions = {
  dbPath?: string;
  brainDir?: string;
  now?: number;
  /** Test seam: override the "is Antigravity running" probe. */
  appAlive?: boolean;
};

export async function collectGemini(opts: GeminiCollectOptions = {}): Promise<AdapterResult> {
  const dbPath = opts.dbPath ?? DEFAULT_DB;
  const brainDir = opts.brainDir ?? DEFAULT_BRAIN;
  const now = opts.now ?? Date.now();

  if (!existsSync(dbPath) && !existsSync(brainDir)) {
    return {
      tool: "gemini",
      agents: [],
      health: "degraded",
      note: "~/.gemini/antigravity not found; open Antigravity",
    };
  }

  const loaded = await loadRows(dbPath);
  let rows: SummaryRow[];
  let degraded = "";
  if (loaded) {
    rows = loaded.rows;
    if (loaded.stale) degraded = "summary DB unreadable; showing last known state";
  } else {
    rows = await rowsFromBrain(brainDir);
    degraded = "summary DB unreadable; derived from transcripts only";
  }

  const appAlive = opts.appAlive ?? (await antigravityAlive(now));

  // Roll sub-agent conversations up into their top-level parent.
  const byId = new Map(rows.map((r) => [r.conversation_id, r]));
  const rootOf = (r: SummaryRow): string => {
    let cur = r;
    for (let i = 0; i < 8 && cur.parent_conversation_id; i += 1) {
      const next = byId.get(cur.parent_conversation_id);
      if (!next) return cur.parent_conversation_id;
      cur = next;
    }
    return cur.conversation_id;
  };
  const busyChildren = new Map<string, number>();
  const childMtime = new Map<string, number>();
  for (const r of rows) {
    if (!r.parent_conversation_id) continue;
    const root = rootOf(r);
    const running =
      Boolean(Number(r.not_fully_idle)) || /RUNNING/i.test(r.status || "");
    if (running) busyChildren.set(root, (busyChildren.get(root) ?? 0) + 1);
    const t = parseDbTime(r.last_modified_time);
    if (t > (childMtime.get(root) ?? 0)) childMtime.set(root, t);
  }

  const roots = rows
    .filter((r) => !r.parent_conversation_id)
    .sort(
      (a, b) =>
        Math.max(parseDbTime(b.last_modified_time), childMtime.get(b.conversation_id) ?? 0) -
        Math.max(parseDbTime(a.last_modified_time), childMtime.get(a.conversation_id) ?? 0),
    )
    .slice(0, MAX_AGENTS);

  const agents: RawAgent[] = [];
  for (const row of roots) {
    const rowTime = Math.max(
      parseDbTime(row.last_modified_time),
      childMtime.get(row.conversation_id) ?? 0,
    );
    const kids = busyChildren.get(row.conversation_id) ?? 0;
    const tr = await tailFor(transcriptPath(brainDir, row.conversation_id), now);
    const lastActivity = Math.max(rowTime, tr?.mtimeMs ?? 0);
    const { state, detail } = decideState({
      row,
      tail: tr?.info ?? null,
      now,
      appAlive,
      busyChildren: kids,
      grew: tr?.grew ?? false,
      lastActivity,
    });
    agents.push({
      id: row.conversation_id,
      title: titleFor(row),
      state,
      updatedAt: lastActivity || rowTime,
      focusAction: { kind: "activate_app", payload: "Antigravity" },
      ...((state === "needs_input" || state === "thinking") && detail ? { detail } : {}),
    });
  }

  const active = agents.some((a) => a.state !== "idle");
  const note = degraded
    ? degraded
    : agents.length
      ? active
        ? "Gemini (Antigravity) activity from conversation summaries"
        : "Antigravity conversations found; no active turn detected"
      : "No recent Antigravity conversations";
  return {
    tool: "gemini",
    agents,
    health: degraded ? "degraded" : agents.length && active ? "ok" : "degraded",
    note,
  };
}

export const geminiAdapter: ToolAdapter = {
  tool: "gemini",
  collect: () => collectGemini(),
};
