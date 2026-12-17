import { existsSync, watch, type FSWatcher } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { AgentState, RawAgent } from "../types.js";
import { invalidateStatus } from "../lib/cache.js";
import type { AdapterResult, ToolAdapter } from "./types.js";

const CLAUDE_HOME = process.env.CLAUDE_HOME || join(homedir(), ".claude");
const PROJECTS = join(CLAUDE_HOME, "projects");
const SESSIONS_META = join(CLAUDE_HOME, "sessions");
const DESKTOP_SESSIONS = join(
  homedir(),
  "Library/Application Support/Claude/claude-code-sessions",
);

/** Parent / subagent rollouts can be huge — only need the recent tail. */
const TAIL_BYTES = 512_000;
const TAIL_LINES = 80;

/**
 * Swallowed collector errors used to vanish silently. Report each distinct
 * source a few times to stderr, then go quiet so a persistent fault cannot
 * flood the log.
 */
const WARN_LIMIT = 5;
const warnCounts = new Map<string, number>();

export function warnLimited(where: string, err: unknown): void {
  const n = (warnCounts.get(where) ?? 0) + 1;
  warnCounts.set(where, n);
  if (n > WARN_LIMIT) return;
  const code = (err as NodeJS.ErrnoException | null)?.code;
  const msg = err instanceof Error ? err.message : String(err);
  const tail = n === WARN_LIMIT ? " (further messages suppressed)" : "";
  process.stderr.write(
    `[vibe-deck] ${where}: ${code ? `${code} ` : ""}${msg}${tail}\n`,
  );
}

/** ENOENT just means a file vanished between readdir and stat — not a fault. */
function warnUnlessGone(where: string, err: unknown): void {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return;
  warnLimited(where, err);
}

let watchBooted = false;
let watcher: FSWatcher | null = null;
let reindexTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleInvalidate(): void {
  if (reindexTimer) clearTimeout(reindexTimer);
  reindexTimer = setTimeout(() => {
    reindexTimer = null;
    invalidateStatus("claude");
  }, 80);
}

function ensureWatcher(): void {
  if (watchBooted || !existsSync(PROJECTS)) return;
  watchBooted = true;
  // ~/.claude/projects is huge — avoid recursive watch (EMFILE).
  // Paint polling already refreshes every few seconds; shallow watch is enough
  // to notice new project folders / top-level session files.
  try {
    watcher = watch(PROJECTS, (_evt, filename) => {
      if (
        filename &&
        !String(filename).endsWith(".jsonl") &&
        !String(filename).includes(".")
      ) {
        // directory change — still invalidate
        scheduleInvalidate();
        return;
      }
      if (filename && !String(filename).endsWith(".jsonl")) return;
      scheduleInvalidate();
    });
    watcher.on("error", () => {
      // EMFILE / unsupported — rely on paint polling
      try {
        watcher?.close();
      } catch {
        // ignore
      }
      watcher = null;
    });
  } catch {
    // watch unsupported — paint polling is enough
  }
}

/** thinking silence limit: 5 min, or 30 min while a tool call awaits its result
 * (long builds, approval waits). */
const THINKING_SILENCE_SEC = 300;
const PENDING_TOOL_SILENCE_SEC = 60 * 30;

export function ageState(
  state: Exclude<AgentState, "empty">,
  ageSec: number,
  pending = false,
): Exclude<AgentState, "empty"> {
  // done は 30 分保持（未確認の完了 — plugin 側が 90 秒超を深緑 done_old 表示）。
  if (state === "done" && ageSec > 60 * 30) return "idle";
  if (
    state === "thinking" &&
    ageSec > (pending ? PENDING_TOOL_SILENCE_SEC : THINKING_SILENCE_SEC)
  ) {
    return "idle";
  }
  if (state === "needs_input" && ageSec > 60 * 30) return "idle";
  return state;
}

async function walkJsonl(
  dir: string,
  out: { file: string; mtime: number; size: number }[],
  depth = 0,
): Promise<void> {
  if (depth > 6 || !existsSync(dir)) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    warnUnlessGone("claude walk readdir", err);
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkJsonl(full, out, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      try {
        const st = await stat(full);
        // Ignore stale history (keep active desktop + recent CLI work).
        if (Date.now() - st.mtimeMs > 1000 * 60 * 60 * 12) continue;
        out.push({ file: full, mtime: st.mtimeMs, size: st.size });
      } catch (err) {
        warnUnlessGone("claude walk stat", err);
      }
    }
  }
}

/** Group parent + subagent jsonl under one Claude session id. */
function sessionKey(file: string): string {
  const name = basename(file, ".jsonl");
  if (name.startsWith("agent-")) {
    // .../<sessionId>/subagents/agent-xxx.jsonl
    return basename(dirname(dirname(file)));
  }
  return name;
}

async function readTail(file: string): Promise<string> {
  const st = await stat(file);
  if (st.size <= TAIL_BYTES) {
    const fh = await open(file, "r");
    try {
      const buf = Buffer.alloc(st.size);
      await fh.read(buf, 0, st.size, 0);
      return buf.toString("utf8");
    } finally {
      await fh.close();
    }
  }
  const start = st.size - TAIL_BYTES;
  const fh = await open(file, "r");
  try {
    const buf = Buffer.alloc(TAIL_BYTES);
    await fh.read(buf, 0, TAIL_BYTES, start);
    const text = buf.toString("utf8");
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(nl + 1) : text;
  } finally {
    await fh.close();
  }
}

type Parsed = {
  state: Exclude<AgentState, "empty">;
  title: string;
  /** needs_input のみ: 末尾 assistant tool_use の要約（最大30字）. */
  detail?: string;
  /** The trailing assistant tool_use has no result yet (tool running or
   * awaiting approval) — silence is expected, so thinking is held longer. */
  pending?: boolean;
};

const DETAIL_MAX_CHARS = 30;

/** Input keys most likely to describe what a tool call is about to do. */
const SUMMARY_KEYS = [
  "command",
  "file_path",
  "path",
  "url",
  "pattern",
  "prompt",
  "description",
  "query",
] as const;

/**
 * Summarize one tool_use as "ツール名: 入力要約", truncated to 30 chars
 * (code points, so surrogate pairs never get split). Exported for tests.
 */
export function summarizeToolUse(name: string, input: unknown): string {
  const obj =
    input && typeof input === "object"
      ? (input as Record<string, unknown>)
      : {};
  let summary = "";
  // AskUserQuestion carries the question text itself — prefer it.
  const questions = obj.questions;
  if (Array.isArray(questions) && questions[0] && typeof questions[0] === "object") {
    const q = (questions[0] as Record<string, unknown>).question;
    if (typeof q === "string") summary = q;
  }
  if (!summary) {
    for (const key of SUMMARY_KEYS) {
      const v = obj[key];
      if (typeof v === "string" && v.trim()) {
        summary = v;
        break;
      }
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
  const clean = summary.replace(/\s+/g, " ").trim();
  const base = clean ? `${name}: ${clean}` : name;
  const chars = [...base];
  if (chars.length <= DETAIL_MAX_CHARS) return base;
  return chars.slice(0, DETAIL_MAX_CHARS - 1).join("") + "…";
}

export function inferFromLines(lines: string[], fallbackTitle: string): Parsed {
  let state: Exclude<AgentState, "empty"> = "idle";
  let title = fallbackTitle;
  let saw = false;
  let lastToolUse: { name: string; input: unknown } | null = null;
  let pending = false;

  for (const line of lines) {
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = String(obj.type || "");

    if (type === "custom-title" && typeof obj.customTitle === "string") {
      title = obj.customTitle.slice(0, 40);
      continue;
    }
    if (
      type === "last-prompt" ||
      type === "mode" ||
      type === "queue-operation" ||
      type === "system" ||
      type === "attachment"
    ) {
      continue;
    }

    const message =
      obj.message && typeof obj.message === "object"
        ? (obj.message as Record<string, unknown>)
        : null;
    const stop = message && typeof message.stop_reason === "string"
      ? message.stop_reason
      : "";
    const content = message?.content;
    const contentTypes = Array.isArray(content)
      ? content
          .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
          .map((c) => String(c.type || ""))
      : [];
    const toolUses = Array.isArray(content)
      ? content
          .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
          .filter((c) => c.type === "tool_use")
      : [];
    const toolNames = toolUses.map((c) => String(c.name || ""));

    if (type === "assistant") {
      saw = true;
      // Remember the trailing assistant's last tool_use — needs_input detail.
      // A tool-less assistant line clears it (the approval is no longer live).
      const lastUse = toolUses[toolUses.length - 1];
      lastToolUse = lastUse
        ? { name: String(lastUse.name || ""), input: lastUse.input }
        : null;
      pending = toolUses.length > 0;
      if (
        toolNames.some((n) => /AskUserQuestion|AskUser|Permission/i.test(n))
      ) {
        state = "needs_input";
      } else if (
        stop === "tool_use" ||
        contentTypes.includes("tool_use") ||
        contentTypes.includes("thinking")
      ) {
        state = "thinking";
      } else if (stop === "end_turn" || contentTypes.includes("text")) {
        state = "done";
      } else {
        state = "thinking";
      }
      continue;
    }

    if (type === "user") {
      saw = true;
      // A tool result (agent continues) and a bare user prompt (a turn is
      // starting) both mean thinking, with nothing pending.
      state = "thinking";
      pending = false;
    }
  }

  if (!saw) state = "idle";
  const pendingFlag = pending && state === "thinking" ? { pending: true } : {};
  // Keep the pending tool_use summary for thinking too: a Notification-hook
  // event can flip thinking → needs_input at the server layer, and the card
  // then needs to say what is awaiting approval.
  if ((state === "needs_input" || state === "thinking") && lastToolUse?.name) {
    return {
      state,
      title,
      detail: summarizeToolUse(lastToolUse.name, lastToolUse.input),
      ...pendingFlag,
    };
  }
  return { state, title, ...pendingFlag };
}

/** Rarely-changing name sources are re-read at most this often. */
const NAME_CACHE_TTL_MS = 30_000;
/** One filesystem walk serves every poll inside this window. */
const SCAN_TTL_MS = 3000;

let desktopTitleCache: { at: number; map: Map<string, string> } | null = null;

async function loadDesktopTitles(now = Date.now()): Promise<Map<string, string>> {
  if (desktopTitleCache && now - desktopTitleCache.at < NAME_CACHE_TTL_MS) {
    return desktopTitleCache.map;
  }
  const map = new Map<string, string>();
  desktopTitleCache = { at: now, map };
  if (!existsSync(DESKTOP_SESSIONS)) return map;
  const files: string[] = [];
  async function walk(dir: string, depth = 0): Promise<void> {
    if (depth > 5) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      warnUnlessGone("claude desktop readdir", err);
      return;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) await walk(full, depth + 1);
      else if (e.isFile() && e.name.endsWith(".json")) files.push(full);
    }
  }
  await walk(DESKTOP_SESSIONS);
  // Newest first, so the cap drops the oldest sessions rather than random ones.
  const dated: { file: string; mtime: number }[] = [];
  for (const file of files) {
    try {
      dated.push({ file, mtime: (await stat(file)).mtimeMs });
    } catch (err) {
      warnUnlessGone("claude desktop stat", err);
    }
  }
  dated.sort((a, b) => b.mtime - a.mtime);
  for (const { file } of dated.slice(0, 200)) {
    try {
      const raw = JSON.parse(await readFile(file, "utf8")) as Record<
        string,
        unknown
      >;
      const cliId = String(raw.cliSessionId || "");
      const title = String(raw.title || "");
      if (cliId && title) map.set(cliId, title.slice(0, 40));
    } catch (err) {
      warnUnlessGone("claude desktop session json", err);
    }
  }
  return map;
}

let metaNameCache: { at: number; map: Map<string, string> } | null = null;

async function loadSessionMetaNames(now = Date.now()): Promise<Map<string, string>> {
  if (metaNameCache && now - metaNameCache.at < NAME_CACHE_TTL_MS) {
    return metaNameCache.map;
  }
  const map = new Map<string, string>();
  metaNameCache = { at: now, map };
  if (!existsSync(SESSIONS_META)) return map;
  let entries;
  try {
    entries = await readdir(SESSIONS_META);
  } catch (err) {
    warnUnlessGone("claude sessions readdir", err);
    return map;
  }
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    try {
      const raw = JSON.parse(
        await readFile(join(SESSIONS_META, name), "utf8"),
      ) as Record<string, unknown>;
      const id = String(raw.sessionId || "");
      const label = String(raw.name || raw.cwd || "");
      if (id && label) map.set(id, label.slice(0, 40));
    } catch (err) {
      warnUnlessGone("claude sessions json", err);
    }
  }
  return map;
}

/**
 * A subagent / background-task file counts as running if it GREW within this
 * window. Growth is sampled at poll time, so a subagent that is silent for a
 * few seconds (one long tool call) must not flip the lane blue → green → blue.
 */
const LIVE_HOLD_MS = 75_000;
/** First sighting has no growth to compare; trust a very fresh mtime only. */
const FIRST_SIGHT_FRESH_MS = 10_000;

/** Harness scratch root: /private/tmp/claude-<uid>/<project>/<session>/tasks */
const TASK_ROOT = process.env.VIBE_DECK_TASK_ROOT || "/private/tmp";

/**
 * Liveness by GROWTH, not mtime: Claude Code re-touches finished subagent
 * transcripts (all 9 of a long session showed "now" as their mtime), so a
 * timestamp check reported dead agents as running. Per file we remember
 *   liveAt     — when it last gained bytes (alive for LIVE_HOLD_MS after),
 *   activityAt — the same moment, used as the session's activity time so a
 *                re-touched finished record never looks fresh.
 * On growth the moment is the file's mtime (the real write time), capped at
 * now, so hook events (which carry a precise time) are not wrongly superseded
 * by the poll's sampling lag. First sighting: activity = mtime; alive only
 * when mtime is within FIRST_SIGHT_FRESH_MS.
 */
export class GrowthTracker {
  private seen = new Map<
    string,
    { size: number; liveAt: number; activityAt: number }
  >();

  observe(
    file: string,
    size: number,
    mtime: number,
    now = Date.now(),
  ): { live: boolean; activityAt: number } {
    let rec = this.seen.get(file);
    if (!rec) {
      rec = {
        size,
        liveAt: now - mtime <= FIRST_SIGHT_FRESH_MS ? mtime : 0,
        activityAt: mtime,
      };
      this.seen.set(file, rec);
    } else {
      if (size > rec.size) {
        const at = Math.min(now, mtime);
        rec.liveAt = at;
        rec.activityAt = at;
      }
      rec.size = size;
    }
    return { live: now - rec.liveAt <= LIVE_HOLD_MS, activityAt: rec.activityAt };
  }

  /** Forget every file not in `keep` — without this the map grows forever. */
  sweep(keep: Set<string>): void {
    for (const key of this.seen.keys()) {
      if (!keep.has(key)) this.seen.delete(key);
    }
  }

  clear(): void {
    this.seen.clear();
  }

  get size(): number {
    return this.seen.size;
  }
}

const transcriptGrowth = new GrowthTracker();
const taskGrowth = new GrowthTracker();

/** Test seam. */
export function resetGrowthTracking(): void {
  transcriptGrowth.clear();
  taskGrowth.clear();
  scanCache = null;
  taskScan = null;
  parseCache.clear();
}

type FileStat = { file: string; mtime: number; size: number };

/**
 * Background bash tasks never touch the transcript, so a session running one
 * looks idle. Their output files live under the harness scratch dir keyed by
 * session id — a growing one means the session is still busy.
 */
const TASK_SCAN_TTL_MS = 5000;
let taskScan: { at: number; busy: Set<string> } | null = null;

/**
 * ONE scan per few seconds builds the set of session ids with a growing
 * background-task output. Scanning per session on every poll walked the whole
 * scratch tree and wedged the collector — never do that again.
 */
async function busyBackgroundSessions(now = Date.now()): Promise<Set<string>> {
  if (taskScan && now - taskScan.at < TASK_SCAN_TTL_MS) return taskScan.busy;
  const busy = new Set<string>();
  const seenFiles = new Set<string>();
  try {
    const roots = (await readdir(TASK_ROOT)).filter((n) =>
      n.startsWith("claude-"),
    );
    for (const root of roots) {
      const base = join(TASK_ROOT, root);
      let projects: string[];
      try {
        projects = await readdir(base);
      } catch {
        continue;
      }
      for (const project of projects) {
        const projectDir = join(base, project);
        let sessions: string[];
        try {
          sessions = await readdir(projectDir);
        } catch {
          continue;
        }
        for (const session of sessions) {
          const dir = join(projectDir, session, "tasks");
          let entries: string[];
          try {
            entries = await readdir(dir);
          } catch {
            continue;
          }
          for (const name of entries) {
            if (!name.endsWith(".output")) continue;
            try {
              const full = join(dir, name);
              const st = await stat(full);
              seenFiles.add(full);
              if (taskGrowth.observe(full, st.size, st.mtimeMs, now).live) {
                busy.add(session);
              }
            } catch (err) {
              warnUnlessGone("claude task stat", err);
            }
          }
        }
      }
    }
  } catch (err) {
    // scratch root unavailable — treat as "nothing running"
    warnUnlessGone("claude task scan", err);
  }
  taskGrowth.sweep(seenFiles);
  taskScan = { at: now, busy };
  return busy;
}

export function countLiveSubagents(files: FileStat[], now = Date.now()): number {
  let live = 0;
  for (const f of files) {
    if (!basename(f.file).startsWith("agent-")) continue;
    if (transcriptGrowth.observe(f.file, f.size, f.mtime, now).live) live += 1;
  }
  return live;
}

/** Latest growth (or first-seen mtime) among a session's files. */
export function sessionActivityAt(files: FileStat[], now = Date.now()): number {
  let at = 0;
  for (const f of files) {
    const a = transcriptGrowth.observe(f.file, f.size, f.mtime, now).activityAt;
    if (a > at) at = a;
  }
  return at;
}

/** The session's own transcript decides state; subagent files only count. */
export function pickParentFile(id: string, files: FileStat[]): FileStat | undefined {
  const parent = files.find((f) => basename(f.file) === `${id}.jsonl`);
  if (parent) return parent;
  const own = files.filter((f) => !basename(f.file).startsWith("agent-"));
  const pool = own.length ? own : files;
  return [...pool].sort((a, b) => b.mtime - a.mtime)[0];
}

let scanCache: { at: number; files: FileStat[] } | null = null;

async function scanTranscripts(now = Date.now()): Promise<FileStat[]> {
  if (scanCache && now - scanCache.at < SCAN_TTL_MS) return scanCache.files;
  const files: FileStat[] = [];
  await walkJsonl(PROJECTS, files);
  const present = new Set(files.map((f) => f.file));
  transcriptGrowth.sweep(present);
  for (const key of parseCache.keys()) {
    if (!present.has(key)) parseCache.delete(key);
  }
  scanCache = { at: now, files };
  return files;
}

/** Tail parse keyed by (file, size, mtime): unchanged files are never re-read. */
const parseCache = new Map<
  string,
  { size: number; mtime: number; parsed: Parsed }
>();

async function parseFileCached(f: FileStat): Promise<Parsed | null> {
  const hit = parseCache.get(f.file);
  if (hit && hit.size === f.size && hit.mtime === f.mtime) return hit.parsed;
  let text: string;
  try {
    text = await readTail(f.file);
  } catch (err) {
    warnUnlessGone("claude readTail", err);
    return null;
  }
  const lines = text.trim().split(/\n+/).slice(-TAIL_LINES);
  const parsed = inferFromLines(lines, "");
  parseCache.set(f.file, { size: f.size, mtime: f.mtime, parsed });
  return parsed;
}

async function parseGroupedSessions(): Promise<RawAgent[]> {
  const now = Date.now();
  const ranked = await scanTranscripts(now);
  if (!ranked.length) return [];

  type Group = {
    id: string;
    activityAt: number;
    files: FileStat[];
  };
  const groups = new Map<string, Group>();
  for (const item of ranked) {
    const id = sessionKey(item.file);
    const g = groups.get(id) || { id, activityAt: 0, files: [] };
    g.files.push(item);
    groups.set(id, g);
  }
  for (const g of groups.values()) g.activityAt = sessionActivityAt(g.files, now);

  const ordered = [...groups.values()].sort((a, b) => b.activityAt - a.activityAt);
  const [desktopTitles, metaNames] = await Promise.all([
    loadDesktopTitles(now),
    loadSessionMetaNames(now),
  ]);

  const backgroundBusy = await busyBackgroundSessions(now);

  const agents: RawAgent[] = [];
  for (const g of ordered.slice(0, 8)) {
    // State comes from the session's own transcript; a finished subagent's
    // file must not decide it.
    const parentFile = pickParentFile(g.id, g.files);
    const parsed = parentFile ? await parseFileCached(parentFile) : null;
    if (!parsed) continue;
    const fallback =
      desktopTitles.get(g.id) ||
      metaNames.get(g.id) ||
      g.id.slice(0, 36);
    const ageSec = (now - g.activityAt) / 1000;
    let state = ageState(parsed.state, ageSec, parsed.pending);
    let detail = parsed.detail;
    // Background subagents keep working after the main loop's turn ends, so
    // the parent transcript (and the Stop hook) both say "done" while the
    // session is in fact still busy. Live subagent files outrank that.
    const busySubagents = countLiveSubagents(g.files, now);
    const busyTask = busySubagents === 0 && backgroundBusy.has(g.id);
    if (
      (busySubagents > 0 || busyTask) &&
      state !== "needs_input" &&
      state !== "error"
    ) {
      state = "thinking";
      detail = busySubagents
        ? busySubagents === 1
          ? "サブエージェント実行中"
          : `サブエージェント ${busySubagents} 件実行中`
        : "バックグラウンド実行中";
    }
    agents.push({
      id: g.id,
      title: parsed.title || fallback,
      state,
      updatedAt: g.activityAt,
      focusAction: { kind: "activate_app", payload: "Claude" },
      // Aging can demote to idle; the detail must not outlive activity.
      ...((state === "needs_input" || state === "thinking") && detail
        ? { detail }
        : {}),
    });
  }
  return agents;
}

export const claudeAdapter: ToolAdapter = {
  tool: "claude",
  async collect(): Promise<AdapterResult> {
    ensureWatcher();

    if (!existsSync(PROJECTS)) {
      return {
        tool: "claude",
        agents: [],
        health: "degraded",
        note: "~/.claude/projects not found; open Claude Code desktop",
      };
    }

    let agents: RawAgent[];
    try {
      agents = await parseGroupedSessions();
    } catch (err) {
      warnLimited("claude collect", err);
      return {
        tool: "claude",
        agents: [],
        health: "degraded",
        note: "Claude collector error (see bridge stderr)",
      };
    }
    const active = agents.some((a) => a.state !== "idle");
    return {
      tool: "claude",
      agents,
      health: agents.length ? (active ? "ok" : "degraded") : "degraded",
      note: agents.length
        ? active
          ? "Claude Code activity from local session transcripts"
          : "Claude sessions found; no active turn detected"
        : "No recent Claude Code session signals",
    };
  },
};

export function stopClaudeWatcher(): void {
  watcher?.close();
  watcher = null;
  watchBooted = false;
}
