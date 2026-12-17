import { existsSync, watch, type FSWatcher } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { FocusAction, RawAgent } from "../types.js";
import { invalidateStatus } from "../lib/cache.js";
import { decodeProjectDirCached } from "../lib/projectpath.js";
import type { AdapterResult, ToolAdapter } from "./types.js";
import { warnLimited } from "./claude.js";

const execFileAsync = promisify(execFile);
const CURSOR_HOME = join(homedir(), ".cursor");
const PROJECTS = join(CURSOR_HOME, "projects");

/** How the transcript ends — independent of age, so it can be cached. */
export type CursorKind =
  | "needs_input"
  | "error"
  | "done"
  | "turn_open"
  | "empty";

type FileCache = {
  size: number;
  mtime: number;
  kind: CursorKind;
  title: string;
};

const fileCache = new Map<string, FileCache>();
let transcriptIndex: { file: string; mtime: number; size: number }[] = [];
let indexAt = 0;
let watchers: FSWatcher[] = [];
let watchBooted = false;
let reindexTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleReindex(): void {
  if (reindexTimer) clearTimeout(reindexTimer);
  reindexTimer = setTimeout(() => {
    reindexTimer = null;
    void rebuildIndex().then(() => invalidateStatus("cursor"));
  }, 80);
}

const RUNNING_TTL_MS = 10_000;
let runningCache: { at: number; value: boolean } | null = null;

/** Only consulted when no transcript exists, and at most every 10 s. */
async function cursorRunning(): Promise<boolean> {
  if (runningCache && Date.now() - runningCache.at < RUNNING_TTL_MS) {
    return runningCache.value;
  }
  let value = false;
  try {
    const { stdout } = await execFileAsync("pgrep", ["-lf", "Cursor"], {
      timeout: 800,
    });
    value = /Cursor\.app|Cursor Helper/i.test(stdout);
  } catch {
    value = false; // pgrep exits 1 when nothing matches
  }
  runningCache = { at: Date.now(), value };
  return value;
}

async function walkJsonl(dir: string, out: string[], depth = 0): Promise<void> {
  if (depth > 3) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      warnLimited("cursor walk readdir", err);
    }
    return;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) await walkJsonl(full, out, depth + 1);
    else if (e.name.endsWith(".jsonl")) out.push(full);
  }
}

const STALE_MS = 1000 * 60 * 60 * 6;

async function rebuildIndex(): Promise<void> {
  if (!existsSync(PROJECTS)) {
    transcriptIndex = [];
    indexAt = Date.now();
    return;
  }
  let projects: string[] = [];
  try {
    projects = await readdir(PROJECTS);
  } catch (err) {
    warnLimited("cursor projects readdir", err);
    transcriptIndex = [];
    indexAt = Date.now();
    return;
  }
  // No count cap: the project list is old-first/alphabetical, so any slice
  // dropped the freshest sessions. The cutoff is the transcript mtime.
  const files: string[] = [];
  const BATCH = 32;
  for (let i = 0; i < projects.length; i += BATCH) {
    await Promise.all(
      projects
        .slice(i, i + BATCH)
        .map((proj) => walkJsonl(join(PROJECTS, proj, "agent-transcripts"), files)),
    );
  }

  const ranked: { file: string; mtime: number; size: number }[] = [];
  const live = new Set<string>();
  const now = Date.now();
  for (const file of files) {
    try {
      const st = await stat(file);
      if (now - st.mtimeMs > STALE_MS) continue;
      ranked.push({ file, mtime: st.mtimeMs, size: st.size });
      live.add(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        warnLimited("cursor stat", err);
      }
    }
  }
  ranked.sort((a, b) => b.mtime - a.mtime);
  transcriptIndex = ranked;
  indexAt = Date.now();

  for (const key of fileCache.keys()) {
    if (!live.has(key)) fileCache.delete(key);
  }
}

function ensureWatchers(): void {
  if (watchBooted) return;
  watchBooted = true;
  if (!existsSync(PROJECTS)) return;
  try {
    const root = watch(PROJECTS, { recursive: true }, (_evt, filename) => {
      if (filename && !String(filename).endsWith(".jsonl")) return;
      scheduleReindex();
    });
    // An unhandled FSWatcher "error" event kills the whole process.
    root.on("error", (err) => {
      warnLimited("cursor watcher", err);
      try {
        root.close();
      } catch {
        // ignore
      }
      watchers = watchers.filter((w) => w !== root);
    });
    watchers.push(root);
  } catch {
    // recursive watch unsupported — fall back to periodic reindex
  }
}

/** done を維持する時間（未確認の完了を残す — plugin 側が 90 秒超を深緑表示）。 */
const DONE_HOLD_SEC = 60 * 30;
/** A turn with no turn_ended yet may run silently this long. */
const OPEN_TURN_SEC = 60 * 30;

const NEEDS_INPUT_MARKERS = new Set([
  "needs_input",
  "waiting_for_user",
  "awaiting_approval",
  "approval_requested",
]);

/**
 * Classify the transcript by its last parseable JSON line, using fields only —
 * never a regex over free text (assistant prose can contain any word).
 * `{"type":"turn_ended","status":"success|error|aborted"}` closes a turn;
 * anything after the last such line (user / assistant / tool) is an open turn.
 */
export function classifyLines(lines: string[]): CursorKind {
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 6); i -= 1) {
    let obj: unknown;
    try {
      obj = JSON.parse(lines[i]);
    } catch {
      continue; // partial write at the tail — look one line back
    }
    if (!obj || typeof obj !== "object") continue;
    const o = obj as Record<string, unknown>;
    const marker = [o.type, o.status, o.event]
      .filter((v): v is string => typeof v === "string")
      .map((v) => v.toLowerCase());
    if (marker.some((m) => NEEDS_INPUT_MARKERS.has(m))) return "needs_input";
    if (o.type === "turn_ended") {
      return String(o.status || "").toLowerCase() === "error" ? "error" : "done";
    }
    return "turn_open";
  }
  return "empty";
}

export function stateFromKind(
  kind: CursorKind,
  ageSec: number,
): RawAgent["state"] {
  switch (kind) {
    case "error":
      return ageSec <= DONE_HOLD_SEC ? "error" : "idle";
    case "needs_input":
      return ageSec <= DONE_HOLD_SEC ? "needs_input" : "idle";
    case "done":
      return ageSec <= DONE_HOLD_SEC ? "done" : "idle";
    case "turn_open":
      return ageSec <= OPEN_TURN_SEC ? "thinking" : "idle";
    default:
      return "idle";
  }
}

export function inferState(lines: string[], ageSec: number): RawAgent["state"] {
  return stateFromKind(classifyLines(lines), ageSec);
}

/** Project folder name first (user preference); query words only when the
 * project dir is an anonymous epoch id. */
function titleFromTranscript(lines: string[], file: string): string {
  const proj = file.split("/projects/")[1]?.split("/")[0] ?? "";
  if (proj && !/^\d{13}$/.test(proj)) {
    return proj.replace(/^Users-[^-]+-/, "").slice(0, 28) || "Cursor";
  }
  for (const line of lines.slice(0, 3)) {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (obj.role !== "user") continue;
      const msg = obj.message as Record<string, unknown> | undefined;
      const content = Array.isArray(msg?.content) ? msg.content : [];
      for (const c of content) {
        const text = typeof c?.text === "string" ? c.text : "";
        const q = text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/);
        const words = (q ? q[1] : text).replace(/\s+/g, " ").trim();
        if (words) return [...words].slice(0, 28).join("");
      }
    } catch {
      // not JSON — keep looking
    }
  }
  if (/^\d{13}$/.test(proj)) {
    const d = new Date(Number(proj));
    return `${d.getMonth() + 1}/${d.getDate()} session`;
  }
  return "Cursor";
}

/**
 * レーン押下時のジャンプ先: プロジェクト dir 名を実パスへ復号できたら
 * cursor:// ディープリンク（Cursor がそのフォルダを開く）、できなければ
 * 従来どおりアプリ前面化。
 */
function focusActionForFile(file: string): FocusAction {
  const proj = file.split("/projects/")[1]?.split("/")[0] ?? "";
  if (proj) {
    const real = decodeProjectDirCached(proj);
    if (real) return { kind: "open_url", payload: `cursor://file${real}` };
  }
  return { kind: "activate_app", payload: "Cursor" };
}

const TAIL_BYTES = 128_000;
const HEAD_BYTES = 64_000;

async function readRange(
  file: string,
  start: number,
  length: number,
): Promise<string> {
  const fh = await open(file, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return buf.toString("utf8", 0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function readCached(
  file: string,
  mtime: number,
  size: number,
): Promise<FileCache | null> {
  const hit = fileCache.get(file);
  if (hit && hit.mtime === mtime && hit.size === size) return hit;
  try {
    // State needs only the tail; the head is read only to title anonymous
    // epoch-id projects.
    const start = Math.max(0, size - TAIL_BYTES);
    let tail = await readRange(file, start, Math.min(size, TAIL_BYTES));
    if (start > 0) tail = tail.slice(tail.indexOf("\n") + 1);
    const tailLines = tail.trim().split(/\n+/).filter(Boolean);
    const proj = file.split("/projects/")[1]?.split("/")[0] ?? "";
    const headLines = /^\d{13}$/.test(proj)
      ? (await readRange(file, 0, Math.min(size, HEAD_BYTES)))
          .split(/\n+/)
          .slice(0, 3)
      : [];
    const entry: FileCache = {
      size,
      mtime,
      kind: classifyLines(tailLines),
      title: titleFromTranscript(headLines, file),
    };
    fileCache.set(file, entry);
    return entry;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      warnLimited("cursor read", err);
    }
    return null;
  }
}

async function agentsFromTranscripts(): Promise<RawAgent[]> {
  ensureWatchers();
  if (indexAt === 0 || Date.now() - indexAt > 5000) {
    await rebuildIndex();
  }

  const agents: RawAgent[] = [];
  for (const item of transcriptIndex.slice(0, 8)) {
    const cached = await readCached(item.file, item.mtime, item.size);
    if (!cached) continue;
    // Recompute state from age even if file unchanged (done→idle expiry).
    const ageSec = (Date.now() - item.mtime) / 1000;
    const state = stateFromKind(cached.kind, ageSec);
    agents.push({
      id: item.file,
      title: cached.title,
      state,
      updatedAt: item.mtime,
      focusAction: focusActionForFile(item.file),
    });
  }
  return agents;
}

export const cursorAdapter: ToolAdapter = {
  tool: "cursor",
  async collect(): Promise<AdapterResult> {
    const fromTranscripts = await agentsFromTranscripts();

    if (fromTranscripts.length) {
      const active = fromTranscripts.some((a) => a.state !== "idle");
      return {
        tool: "cursor",
        agents: fromTranscripts,
        health: active ? "ok" : "degraded",
        note: active
          ? "Cursor agent activity from local transcripts"
          : "Cursor transcripts found; no active turn detected",
      };
    }

    if (await cursorRunning()) {
      return {
        tool: "cursor",
        agents: [
          {
            id: "cursor-app",
            title: "Cursor",
            state: "idle",
            updatedAt: Date.now(),
            focusAction: { kind: "activate_app", payload: "Cursor" },
          },
        ],
        health: "degraded",
        note: "Cursor running; no recent agent transcripts",
      };
    }

    return {
      tool: "cursor",
      agents: [],
      health: "degraded",
      note: "Cursor not detected",
    };
  },
};
