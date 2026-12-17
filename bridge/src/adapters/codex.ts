import { existsSync, watch, type FSWatcher } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import type { AgentState, RawAgent } from "../types.js";
import { invalidateStatus } from "../lib/cache.js";
import type { AdapterResult, ToolAdapter } from "./types.js";
import { ageState, warnLimited } from "./claude.js";

const CODEX_HOME = process.env.CODEX_HOME || join(homedir(), ".codex");
const SESSIONS = join(CODEX_HOME, "sessions");
/** Maps session id → thread_name; the in-file name event sits at the head of
 * huge rollouts where the tail read misses it, so this index is authoritative. */
const SESSION_INDEX = join(CODEX_HOME, "session_index.jsonl");
/** Codex desktop / CLI sessions grow large — only need the recent tail. */
const TAIL_BYTES = 512_000;
const TAIL_LINES = 80;
/** Rollouts untouched for longer than this are history, not live sessions. */
const STALE_MS = 1000 * 60 * 60 * 12;

let indexCache: { mtime: number; names: Map<string, string> } | null = null;

async function threadNames(): Promise<Map<string, string>> {
  try {
    const st = await stat(SESSION_INDEX);
    if (indexCache && indexCache.mtime === st.mtimeMs) return indexCache.names;
    const fh = await open(SESSION_INDEX, "r");
    let text: string;
    try {
      text = (await fh.readFile()).toString("utf8");
    } finally {
      await fh.close();
    }
    const names = new Map<string, string>();
    for (const line of text.split(/\n+/)) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line) as Record<string, unknown>;
        const id = String(o.id || "");
        const name = typeof o.thread_name === "string" ? o.thread_name : "";
        if (id && name) names.set(id, name.slice(0, 40));
      } catch {
        // ignore malformed lines
      }
    }
    indexCache = { mtime: st.mtimeMs, names };
    return names;
  } catch {
    return indexCache?.names ?? new Map();
  }
}

const UUID_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

let watchBooted = false;
let watcher: FSWatcher | null = null;
let reindexTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleInvalidate(): void {
  if (reindexTimer) clearTimeout(reindexTimer);
  reindexTimer = setTimeout(() => {
    reindexTimer = null;
    invalidateStatus("codex");
  }, 80);
}

function ensureWatcher(): void {
  if (watchBooted || !existsSync(SESSIONS)) return;
  watchBooted = true;
  try {
    watcher = watch(SESSIONS, { recursive: true }, (_evt, filename) => {
      if (filename && !String(filename).endsWith(".jsonl")) return;
      scheduleInvalidate();
    });
    // An unhandled FSWatcher "error" event kills the whole process.
    watcher.on("error", (err) => {
      warnLimited("codex watcher", err);
      try {
        watcher?.close();
      } catch {
        // ignore
      }
      watcher = null;
    });
  } catch {
    // recursive watch unsupported on some volumes — polling via paint is enough
  }
}

/** Only explicit session event names — never free-text word matches. */
function mapEventType(raw: string): Exclude<AgentState, "empty"> | null {
  const s = raw.toLowerCase();
  if (
    s === "task_complete" ||
    s === "turn_aborted" ||
    s === "context_compacted"
  ) {
    return "done";
  }
  if (
    s === "task_started" ||
    s === "reasoning" ||
    s === "agent_reasoning" ||
    s === "custom_tool_call" ||
    s === "function_call" ||
    s === "web_search_end" ||
    s === "sub_agent_activity" ||
    s === "agent_message" ||
    s === "message"
  ) {
    return "thinking";
  }
  if (
    s === "needs_input" ||
    s === "waiting_for_user" ||
    s === "awaiting_approval" ||
    s === "approval_requested"
  ) {
    return "needs_input";
  }
  if (s === "error" || s === "failed") return "error";
  if (s === "user_message") return "thinking";
  return null;
}

async function walkSessionJsonl(
  dir: string,
  out: { file: string; mtime: number; size: number }[],
  depth = 0,
): Promise<void> {
  if (depth > 5 || !existsSync(dir)) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      warnLimited("codex walk readdir", err);
    }
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkSessionJsonl(full, out, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      try {
        const st = await stat(full);
        if (Date.now() - st.mtimeMs > STALE_MS) continue;
        out.push({ file: full, mtime: st.mtimeMs, size: st.size });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          warnLimited("codex walk stat", err);
        }
      }
    }
  }
}

function eventName(obj: Record<string, unknown>): string {
  const payload = obj.payload;
  if (payload && typeof payload === "object") {
    const p = payload as Record<string, unknown>;
    if (typeof p.type === "string") return p.type;
    if (typeof p.status === "string") return p.status;
  }
  if (
    typeof obj.type === "string" &&
    obj.type !== "event_msg" &&
    obj.type !== "response_item"
  ) {
    return obj.type;
  }
  if (typeof obj.event === "string") return obj.event;
  if (typeof obj.status === "string") return obj.status;
  return "";
}

/** Read only the end of a session file (Codex desktop rollouts can be 10MB+). */
async function readSessionTail(file: string): Promise<string> {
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

/** Tail parse result before aging; keyed by (file, size, mtime). */
type Parsed = {
  size: number;
  mtime: number;
  state: Exclude<AgentState, "empty">;
  pending: boolean;
  title: string;
};
const parseCache = new Map<string, Parsed>();

/** Codex tool-call events whose result has not arrived yet. */
const CALL_EVENTS = new Set([
  "function_call",
  "custom_tool_call",
  "local_shell_call",
]);

async function parseSession(
  file: string,
  mtime: number,
  size: number,
): Promise<RawAgent | null> {
  let cached = parseCache.get(file);
  if (!cached || cached.size !== size || cached.mtime !== mtime) {
    const fresh = await parseTail(file, mtime, size);
    if (!fresh) return null;
    parseCache.set(file, fresh);
    cached = fresh;
  }
  const ageSec = (Date.now() - mtime) / 1000;
  return {
    id: file,
    title: cached.title,
    state: ageState(cached.state, ageSec, cached.pending),
    updatedAt: mtime,
    // Codex desktop on macOS is packaged as ChatGPT.app (Application Support/Codex).
    focusAction: { kind: "activate_app", payload: "ChatGPT" },
  };
}

async function parseTail(
  file: string,
  mtime: number,
  size: number,
): Promise<Parsed | null> {
  let text: string;
  try {
    text = await readSessionTail(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      warnLimited("codex readTail", err);
    }
    return null;
  }

  const lines = text.trim().split(/\n+/).slice(-TAIL_LINES);
  let state: Exclude<AgentState, "empty"> = "idle";
  // Unnamed sessions fall back to the rollout timestamp id — compress
  // "2026-07-31T10-19-…" into a readable "7/31 10:19" for the lane cards.
  const raw = basename(file).replace(/^rollout-/, "");
  const ts = raw.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})/);
  let title = ts
    ? `${Number(ts[2])}/${Number(ts[3])} ${ts[4]}:${ts[5]}`
    : raw.slice(0, 36);
  const sessionId = raw.match(UUID_RE)?.[1]?.toLowerCase();
  if (sessionId) {
    const named = (await threadNames()).get(sessionId);
    if (named) title = named;
  }
  let sawEvent = false;
  let pending = false;

  for (const line of lines) {
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const name = eventName(obj);
    if (
      !name ||
      name === "token_count" ||
      name === "session_meta" ||
      name === "turn_context" ||
      name === "world_state"
    ) {
      // session_meta may still carry a title
      const payload = obj.payload;
      if (payload && typeof payload === "object") {
        const p = payload as Record<string, unknown>;
        if (typeof p.thread_name === "string") title = p.thread_name.slice(0, 40);
        else if (typeof p.title === "string") title = p.title.slice(0, 40);
      }
      continue;
    }

    const mapped = mapEventType(name);
    if (mapped) {
      state = mapped;
      sawEvent = true;
      pending = CALL_EVENTS.has(name.toLowerCase());
    } else if (/_output$/i.test(name)) {
      pending = false; // the tool result arrived
    }

    const payload = obj.payload;
    if (payload && typeof payload === "object") {
      const p = payload as Record<string, unknown>;
      if (typeof p.thread_name === "string") title = p.thread_name.slice(0, 40);
      else if (typeof p.title === "string") title = p.title.slice(0, 40);
    }
    if (typeof obj.thread_name === "string") title = obj.thread_name.slice(0, 40);
  }

  if (!sawEvent) state = "idle";
  return {
    size,
    mtime,
    state,
    pending: pending && state === "thinking",
    title,
  };
}

export const codexAdapter: ToolAdapter = {
  tool: "codex",
  async collect(): Promise<AdapterResult> {
    ensureWatcher();

    if (!existsSync(SESSIONS)) {
      return {
        tool: "codex",
        agents: [],
        health: "degraded",
        note: "~/.codex/sessions not found; start Codex / ChatGPT app",
      };
    }

    const ranked: { file: string; mtime: number; size: number }[] = [];
    await walkSessionJsonl(SESSIONS, ranked);
    ranked.sort((a, b) => b.mtime - a.mtime);

    const agents: RawAgent[] = [];
    for (const item of ranked.slice(0, 8)) {
      const agent = await parseSession(item.file, item.mtime, item.size);
      if (agent) agents.push(agent);
    }
    const present = new Set(ranked.map((r) => r.file));
    for (const key of parseCache.keys()) {
      if (!present.has(key)) parseCache.delete(key);
    }

    return {
      tool: "codex",
      agents,
      health: agents.length ? "ok" : "degraded",
      note: agents.length
        ? undefined
        : "No Codex session signals yet; commands still work",
    };
  },
};

export function stopCodexWatcher(): void {
  watcher?.close();
  watcher = null;
  watchBooted = false;
}
