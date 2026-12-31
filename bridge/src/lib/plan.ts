/**
 * Plan limits — how much of each AI subscription is left, per window.
 *
 * Every number comes from the tool's own CLI, asked the same way the tool's
 * own /usage screen asks; nothing reads a token or a keychain item, and no
 * call spends usage (all three report 0 tokens / $0):
 *
 *   Claude : `claude -p /usage --no-session-persistence --strict-mcp-config
 *            --setting-sources project` (run in an empty folder: no hooks fire)
 *            → "Current week (all models): 62% used · … · resets Jan 4, 2027 at 11pm"
 *            (and "Current session: …" when the plan has a 5-hour window)
 *   Codex  : `codex app-server` JSON-RPC `account/rateLimits/read`
 *            → primary (300 min) / secondary (10080 min) usedPercent + resetsAt
 *   Gemini : `agy usage --json` (Antigravity)
 *            → per model group, a "5h" and a "weekly" bucket with remaining_fraction
 *
 * Cursor bills by the month (no 5-hour / weekly windows) and has no usage CLI,
 * so it is not shown.
 *
 * Polled in the background, one CLI at a time (Claude 10 min, others 5 min,
 * plus an on-demand refresh throttled to once a minute per tool). The board
 * gets a view with the windows aged: a window whose reset time has passed is
 * shown full again until the next poll.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

export type PlanToolName = "claude" | "codex" | "gemini";
export const PLAN_TOOLS: PlanToolName[] = ["claude", "codex", "gemini"];

export interface PlanWindow {
  kind: "5h" | "week";
  /** 0..100 remaining. */
  remaining: number;
  /** Epoch ms of the next full refresh, when known. */
  resetsAt: number | null;
  windowMs: number;
}

export interface PlanGroup {
  label: string;
  windows: PlanWindow[];
}

export interface PlanSnapshot {
  tool: PlanToolName;
  groups: PlanGroup[];
  /** Index of the group shown on the summary (the one that stops you first). */
  primary: number;
  fetchedAt: number;
}

const H = 60 * 60 * 1000;
const FIVE_H = 5 * H;
const WEEK = 7 * 24 * H;

// --- parsers (pure) -----------------------------------------------------------

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/**
 * "Jan 4, 2027 at 11pm" / "Jan 4 at 3:30pm" / "3pm" → epoch ms (local time;
 * Claude Code prints in the Mac's own time zone). Time-only = the next such
 * time from `now`.
 */
export function parseResetText(text: string, now: number): number | null {
  const m = text
    .trim()
    .match(/^(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,\s*(\d{4}))?\s+at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (!m) return null;
  let hour = Number(m[4]) % 12;
  if (m[6].toLowerCase() === "pm") hour += 12;
  const minute = m[5] ? Number(m[5]) : 0;
  const base = new Date(now);
  if (m[1]) {
    const mon = MONTHS[m[1].toLowerCase()];
    if (mon === undefined) return null;
    let year = m[3] ? Number(m[3]) : base.getFullYear();
    let d = new Date(year, mon, Number(m[2]), hour, minute);
    // "Jan 4" printed in late December without a year = next January.
    if (!m[3] && d.getTime() < now - 24 * H) d = new Date(++year, mon, Number(m[2]), hour, minute);
    return d.getTime();
  }
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hour, minute);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** Text of `claude -p /usage` → groups. Null when nothing recognisable. */
export function parseClaudeUsage(text: string, now: number): PlanGroup[] | null {
  const all: PlanGroup = { label: "Claude", windows: [] };
  const extra: PlanGroup[] = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const m = line.match(/^Current (session|week(?:\s*\(([^)]+)\))?)\s*:\s*(\d{1,3})%\s*used\b(.*)$/i);
    if (!m) continue;
    const used = Math.min(100, Number(m[3]));
    let resetsAt: number | null = null;
    for (const part of m[4].split("·")) {
      const p = part.trim().replace(/\s*\([^)]*\)\s*$/, "");
      if (/^resets\s+/i.test(p)) resetsAt = parseResetText(p.replace(/^resets\s+/i, ""), now);
    }
    const isSession = m[1].toLowerCase() === "session";
    const w: PlanWindow = {
      kind: isSession ? "5h" : "week",
      remaining: 100 - used,
      resetsAt,
      windowMs: isSession ? FIVE_H : WEEK,
    };
    const scope = (m[2] || "").trim();
    if (isSession || !scope || /^all models$/i.test(scope)) all.windows.push(w);
    else extra.push({ label: scope.slice(0, 16), windows: [w] });
  }
  if (!all.windows.length && !extra.length) return null;
  all.windows.sort((a, b) => (a.kind === "5h" ? -1 : 1) - (b.kind === "5h" ? -1 : 1));
  return [all, ...extra].filter((g) => g.windows.length);
}

interface CodexLimitWindow {
  usedPercent?: number;
  windowDurationMins?: number;
  resetsAt?: number;
}

/** `account/rateLimits/read` result → one group. */
export function parseCodexRateLimits(result: unknown): PlanGroup[] | null {
  const rl = (result as { rateLimits?: Record<string, unknown> } | null)?.rateLimits;
  if (!rl || typeof rl !== "object") return null;
  const windows: PlanWindow[] = [];
  for (const key of ["primary", "secondary"]) {
    const w = rl[key] as CodexLimitWindow | undefined;
    if (!w || typeof w.usedPercent !== "number") continue;
    const mins = Number(w.windowDurationMins) || (key === "primary" ? 300 : 10080);
    windows.push({
      kind: mins <= 24 * 60 ? "5h" : "week",
      remaining: Math.max(0, Math.min(100, 100 - w.usedPercent)),
      resetsAt: typeof w.resetsAt === "number" ? w.resetsAt * 1000 : null,
      windowMs: mins * 60 * 1000,
    });
  }
  return windows.length ? [{ label: "Codex", windows }] : null;
}

interface AgyBucket {
  window?: string;
  remaining_fraction?: number;
  reset_time?: string;
}

/** `agy usage --json` → one group per model group. */
export function parseAgyUsage(json: unknown): PlanGroup[] | null {
  const groups = (json as { command?: { data?: { groups?: unknown[] } } } | null)?.command?.data
    ?.groups;
  if (!Array.isArray(groups)) return null;
  const out: PlanGroup[] = [];
  for (const g of groups) {
    const name = String((g as { name?: unknown })?.name || "");
    const buckets = (g as { buckets?: AgyBucket[] })?.buckets;
    if (!Array.isArray(buckets)) continue;
    const windows: PlanWindow[] = [];
    for (const b of buckets) {
      if (typeof b?.remaining_fraction !== "number") continue;
      const five = b.window === "5h";
      const t = b.reset_time ? Date.parse(b.reset_time) : NaN;
      windows.push({
        kind: five ? "5h" : "week",
        remaining: Math.max(0, Math.min(100, Math.round(b.remaining_fraction * 100))),
        resetsAt: Number.isFinite(t) ? t : null,
        windowMs: five ? FIVE_H : WEEK,
      });
    }
    windows.sort((a, b) => (a.kind === "5h" ? -1 : 1) - (b.kind === "5h" ? -1 : 1));
    const label = /^gemini/i.test(name) ? "Gemini" : /claude|gpt/i.test(name) ? "Claude·GPT" : name.slice(0, 16);
    if (windows.length) out.push({ label, windows });
  }
  return out.length ? out : null;
}

// --- view (pure) --------------------------------------------------------------

export interface PlanWindowView {
  kind: "5h" | "week";
  remaining: number;
  /** "あと49分" / "あと3時間" / "1/6(水)" / "回復済み". */
  resetLabel: string;
  /** "49分" / "3時間" / "6日" — for the tight summary. */
  resetShort: string;
  /** Week only: where "remaining" would be at an even pace (0..100). */
  pace: number | null;
  /** Week only: using faster than an even pace would allow. */
  overPace: boolean;
  /** Over pace: when it runs dry at the current rate ("1/2(土) 18時"), else "". */
  runsOutLabel: string;
}

export interface PlanToolView {
  tool: PlanToolName;
  groups: { label: string; windows: PlanWindowView[] }[];
  primary: number;
  /** The window that runs out first in the primary group. */
  binding: PlanWindowView | null;
  /** Last poll is old — numbers may be off. */
  stale: boolean;
  fetchedAt: number;
}

const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];
/** Over pace = this many points below the even-pace line. */
const PACE_SLACK = 10;
const STALE_AFTER_MS = 45 * 60 * 1000;

function clockLabel(at: number, now: number): string {
  const d = new Date(at);
  if (at - now < 20 * H && d.getDate() === new Date(now).getDate()) return `今日${d.getHours()}時`;
  return `${d.getMonth() + 1}/${d.getDate()}(${WEEKDAYS[d.getDay()]})${d.getHours()}時`;
}

function resetTexts(resetsAt: number | null, now: number): { label: string; short: string } {
  if (resetsAt === null) return { label: "", short: "" };
  const ms = resetsAt - now;
  if (ms <= 0) return { label: "回復済み", short: "" };
  const min = Math.ceil(ms / 60000);
  if (min < 60) return { label: `あと${min}分`, short: `${min}分` };
  const hours = Math.round(ms / H);
  if (hours < 24) return { label: `あと${hours}時間`, short: `${hours}時間` };
  const d = new Date(resetsAt);
  const days = Math.round(ms / (24 * H));
  return {
    label: `${d.getMonth() + 1}/${d.getDate()}(${WEEKDAYS[d.getDay()]}) ${d.getHours()}時`,
    short: `${days}日`,
  };
}

export function windowView(w: PlanWindow, now: number): PlanWindowView {
  const passed = w.resetsAt !== null && now >= w.resetsAt;
  const remaining = passed ? 100 : Math.round(w.remaining);
  const { label, short } = resetTexts(w.resetsAt, now);
  let pace: number | null = null;
  if (w.kind === "week" && !passed && w.resetsAt !== null) {
    const left = Math.max(0, Math.min(1, (w.resetsAt - now) / w.windowMs));
    pace = Math.round(left * 100);
  }
  // Not in the first day of a week: one busy morning is not a trend yet.
  const elapsedMs = w.resetsAt !== null ? w.windowMs - (w.resetsAt - now) : 0;
  const overPace =
    pace !== null && elapsedMs >= w.windowMs / 7 && remaining < pace - PACE_SLACK;
  let runsOutLabel = "";
  if (overPace && w.resetsAt !== null) {
    const used = 100 - remaining;
    if (elapsedMs > 0 && used > 0) {
      const at = now + (remaining / used) * elapsedMs;
      if (at < w.resetsAt) runsOutLabel = clockLabel(at, now);
    }
  }
  return {
    kind: w.kind,
    remaining,
    resetLabel: label,
    resetShort: short,
    pace,
    overPace,
    runsOutLabel,
  };
}

function bindingOf(ws: PlanWindowView[]): PlanWindowView | null {
  let best: PlanWindowView | null = null;
  for (const w of ws) if (!best || w.remaining < best.remaining) best = w;
  return best;
}

export function planView(snaps: PlanSnapshot[], now: number): PlanToolView[] {
  return snaps.map((s) => {
    const groups = s.groups.map((g) => ({
      label: g.label,
      windows: g.windows.map((w) => windowView(w, now)),
    }));
    const primary = Math.min(Math.max(0, s.primary), Math.max(0, groups.length - 1));
    return {
      tool: s.tool,
      groups,
      primary,
      binding: groups.length ? bindingOf(groups[primary].windows) : null,
      stale: now - s.fetchedAt > STALE_AFTER_MS,
      fetchedAt: s.fetchedAt,
    };
  });
}

/** Gemini: the group that stops you first goes on the summary. */
export function pickPrimary(tool: PlanToolName, groups: PlanGroup[]): number {
  if (tool !== "gemini") return 0;
  let best = 0;
  let low = Infinity;
  groups.forEach((g, i) => {
    const m = Math.min(...g.windows.map((w) => w.remaining));
    if (m < low) {
      low = m;
      best = i;
    }
  });
  return best;
}

// --- fetchers (side effects) --------------------------------------------------

const EXTRA_DIRS = [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];

/** npm-installed CLIs (codex) live next to a node from nvm; launchd's PATH has none. */
function nodeDirs(): string[] {
  const out = [dirname(process.execPath)];
  try {
    const base = join(homedir(), ".nvm", "versions", "node");
    const vers = readdirSync(base).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of vers) out.push(join(base, v, "bin"));
  } catch {
    // no nvm
  }
  return out;
}

function childPath(): string {
  const dirs = [
    ...(process.env.PATH || "").split(delimiter),
    ...nodeDirs(),
    ...EXTRA_DIRS,
    "/usr/bin",
    "/bin",
  ];
  return [...new Set(dirs.filter(Boolean))].join(delimiter);
}

function findBin(name: string): string | null {
  for (const dir of childPath().split(delimiter)) {
    const p = join(dir, name);
    if (existsSync(p)) return p;
  }
  return null;
}

/** Run a CLI with fixed args (no shell); resolve stdout, reject on timeout / exit≠0. */
function runCli(bin: string, args: string[], timeoutMs: number, cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, {
      cwd,
      env: { ...process.env, PATH: childPath() },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    const timer = setTimeout(() => {
      p.kill("SIGKILL");
      reject(new Error(`${bin} timed out`));
    }, timeoutMs);
    p.stdout.on("data", (d) => {
      if (out.length < 1_000_000) out += d;
    });
    p.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${bin} exited ${code}`));
    });
  });
}

function probeDir(): string {
  // A fixed, empty working directory: Claude Code keys its project folder by
  // cwd, so the probe never lands in a real project's history.
  const dir = join(homedir(), "Library", "Application Support", "Vibe Deck", "usage-probe");
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function fetchClaude(now: number): Promise<PlanGroup[] | null> {
  const bin = findBin("claude");
  if (!bin) return null;
  const out = await runCli(
    bin,
    // --setting-sources project: the probe folder has no settings, so the
    // user's hooks / plugins do not fire every poll (6 s instead of ~25 s).
    [
      "-p",
      "/usage",
      "--no-session-persistence",
      "--strict-mcp-config",
      "--setting-sources",
      "project",
      "--output-format",
      "json",
    ],
    90_000,
    probeDir(),
  );
  const res = JSON.parse(out) as { result?: string; total_cost_usd?: number };
  return parseClaudeUsage(String(res.result || ""), now);
}

function fetchCodex(): Promise<PlanGroup[] | null> {
  const bin = findBin("codex");
  if (!bin) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const p = spawn(bin, ["app-server"], {
      env: { ...process.env, PATH: childPath() },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let buf = "";
    let done = false;
    const finish = (err: Error | null, val: PlanGroup[] | null = null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      p.kill();
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error("codex app-server timed out")), 30_000);
    const send = (o: unknown) => p.stdin.write(JSON.stringify(o) + "\n");
    p.on("error", (e) => finish(e));
    p.stdin.on("error", () => {});
    p.stdout.on("data", (d) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m: { id?: number; result?: unknown; error?: unknown };
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.id === 1) {
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read" });
        } else if (m.id === 2) {
          if (m.error) finish(new Error("rateLimits/read failed"));
          else finish(null, parseCodexRateLimits(m.result));
        }
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "vibe-deck", version: "1.0.0" } } });
  });
}

async function fetchGemini(): Promise<PlanGroup[] | null> {
  const bin = findBin("agy");
  if (!bin) return null;
  const out = await runCli(bin, ["usage", "--json"], 60_000);
  return parseAgyUsage(JSON.parse(out));
}

// --- scheduler ----------------------------------------------------------------

const INTERVAL: Record<PlanToolName, number> = {
  claude: 10 * 60 * 1000,
  codex: 5 * 60 * 1000,
  gemini: 5 * 60 * 1000,
};
const FORCE_MIN_GAP_MS = 60 * 1000;

const snapshots = new Map<PlanToolName, PlanSnapshot>();
const lastTry = new Map<PlanToolName, number>();
const lastError = new Map<PlanToolName, string>();
const forced = new Set<PlanToolName>();
let running = false;
let timer: ReturnType<typeof setInterval> | null = null;

function findBinFor(tool: PlanToolName): string | null {
  return findBin(tool === "gemini" ? "agy" : tool);
}

async function fetchOne(tool: PlanToolName): Promise<void> {
  const now = Date.now();
  lastTry.set(tool, now);
  try {
    const groups =
      tool === "claude" ? await fetchClaude(now) : tool === "codex" ? await fetchCodex() : await fetchGemini();
    if (groups && groups.length) {
      snapshots.set(tool, { tool, groups, primary: pickPrimary(tool, groups), fetchedAt: Date.now() });
      lastError.delete(tool);
    } else {
      lastError.set(tool, findBinFor(tool) ? "no data" : "cli not found");
    }
  } catch (e) {
    lastError.set(tool, String((e as Error)?.message || e).slice(0, 200));
  }
}

async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const now = Date.now();
    for (const tool of PLAN_TOOLS) {
      const last = lastTry.get(tool) ?? 0;
      const due = now - last >= INTERVAL[tool];
      const force = forced.has(tool) && now - last >= FORCE_MIN_GAP_MS;
      if (!due && !force) continue;
      forced.delete(tool);
      await fetchOne(tool); // one CLI at a time
    }
  } finally {
    running = false;
  }
}

/** Background polling (bridge entry point only — tests never start it). */
export function startPlanPolling(): void {
  if (timer || process.env.VIBE_DECK_PLAN === "off") return;
  void tick();
  timer = setInterval(() => void tick(), 15_000);
  timer.unref?.();
}

/** Deck asked for fresh numbers (Fuel key pressed). Throttled per tool. */
export function requestPlanRefresh(): void {
  for (const t of PLAN_TOOLS) forced.add(t);
  if (timer) void tick();
}

export function getPlan(now: number = Date.now()) {
  const snaps = PLAN_TOOLS.map((t) => snapshots.get(t)).filter(Boolean) as PlanSnapshot[];
  return {
    tools: planView(snaps, now),
    errors: Object.fromEntries(lastError),
  };
}

/** Tests only. */
export function setPlanSnapshot(s: PlanSnapshot | null, tool?: PlanToolName): void {
  if (s) snapshots.set(s.tool, s);
  else if (tool) snapshots.delete(tool);
  else snapshots.clear();
}
