/**
 * Fuel gauge — how much room is left, read from the tools' own local logs.
 *
 *   Codex  : the newest rollout's last `token_count` event carries the plan's
 *            rate limits (5-hour and weekly window, used_percent) and the
 *            context use (last_token_usage vs model_context_window).
 *   Claude : the newest transcript's last assistant `usage` = how full the
 *            context window is. Claude Code does not log plan limits locally,
 *            so only context is shown.
 *
 * Read-only, tail-only (never the whole file), cached for FUEL_TTL_MS.
 */
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Meter {
  /** 0..100, rounded. */
  pct: number;
  /** Epoch ms when the window resets (rate limits only). */
  resetsAt?: number;
  /** The logged window has already reset — real use is unknown (≈0). */
  reset?: boolean;
}

export interface FuelReport {
  codex?: { fiveHour?: Meter; week?: Meter; context?: Meter; at: number };
  claude?: { context?: Meter; at: number };
  updatedAt: number;
}

const FUEL_TTL_MS = 30_000;
const TAIL_BYTES = 256 * 1024;
/** A log older than this says nothing about "now" — leave the meter out. */
const STALE_MS = 7 * 24 * 60 * 60 * 1000;
/** Context use only matters for a conversation that is still going. */
const CONTEXT_FRESH_MS = 2 * 60 * 60 * 1000;

/** Pure: drop stale context meters, mark rate windows that already reset. */
export function ageFuel(r: FuelReport, now: number): FuelReport {
  const out: FuelReport = { updatedAt: r.updatedAt };
  if (r.codex) {
    const c = { ...r.codex };
    for (const k of ["fiveHour", "week"] as const) {
      const m = c[k];
      if (m?.resetsAt && m.resetsAt <= now) c[k] = { pct: 0, reset: true };
    }
    if (now - c.at > CONTEXT_FRESH_MS) delete c.context;
    out.codex = c;
  }
  if (r.claude && now - r.claude.at <= CONTEXT_FRESH_MS) out.claude = r.claude;
  return out;
}

function codexHome(): string {
  return process.env.CODEX_HOME || join(homedir(), ".codex");
}

function claudeHome(): string {
  return process.env.CLAUDE_HOME || join(homedir(), ".claude");
}

function clampPct(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

async function readTail(file: string, size: number): Promise<string> {
  const start = Math.max(0, size - TAIL_BYTES);
  const len = size - start;
  const fh = await open(file, "r");
  try {
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, start);
    const text = buf.toString("utf8");
    if (start === 0) return text;
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(nl + 1) : "";
  } finally {
    await fh.close();
  }
}

async function sortedDesc(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((n) => !n.startsWith(".")).sort().reverse();
  } catch {
    return [];
  }
}

/** Newest rollout file under sessions/YYYY/MM/DD (names sort by date). */
async function newestCodexRollout(): Promise<{ file: string; mtime: number; size: number } | null> {
  const root = join(codexHome(), "sessions");
  let best: { file: string; mtime: number; size: number } | null = null;
  let daysSeen = 0;
  for (const y of await sortedDesc(root)) {
    for (const m of await sortedDesc(join(root, y))) {
      for (const d of await sortedDesc(join(root, y, m))) {
        const dir = join(root, y, m, d);
        for (const name of await sortedDesc(dir)) {
          if (!name.endsWith(".jsonl")) continue;
          try {
            const st = await stat(join(dir, name));
            if (!best || st.mtimeMs > best.mtime) {
              best = { file: join(dir, name), mtime: st.mtimeMs, size: st.size };
            }
          } catch {
            // vanished — skip
          }
        }
        // Rollouts are filed by START date; a long session can be filed a
        // day or two back. Three non-empty days is plenty.
        if (best) daysSeen += 1;
        if (daysSeen >= 3) return best;
      }
    }
  }
  return best;
}

/** Pure: last token_count event of a rollout tail → Codex meters. */
export function parseCodexTail(text: string): FuelReport["codex"] | null {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.includes('"token_count"')) continue;
    let j: any;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    const p = j?.payload;
    if (p?.type !== "token_count") continue;
    const out: NonNullable<FuelReport["codex"]> = {
      at: Date.parse(j.timestamp) || Date.now(),
    };
    const rl = p.rate_limits;
    const meter = (w: any): Meter | undefined => {
      const pct = clampPct(w?.used_percent);
      if (pct === null) return undefined;
      const r = Number(w?.resets_at);
      return Number.isFinite(r) && r > 0 ? { pct, resetsAt: r * 1000 } : { pct };
    };
    const five = meter(rl?.primary);
    const week = meter(rl?.secondary);
    if (five) out.fiveHour = five;
    if (week) out.week = week;
    const win = Number(p.info?.model_context_window);
    const used = Number(p.info?.last_token_usage?.input_tokens);
    if (win > 0 && used >= 0) {
      const pct = clampPct((used / win) * 100);
      if (pct !== null) out.context = { pct };
    }
    return out.fiveHour || out.week || out.context ? out : null;
  }
  return null;
}

/** Newest top-level Claude Code transcript (subagent files excluded). */
async function newestClaudeTranscript(): Promise<{ file: string; mtime: number; size: number } | null> {
  const root = join(claudeHome(), "projects");
  let best: { file: string; mtime: number; size: number } | null = null;
  let projects: string[] = [];
  try {
    projects = await readdir(root);
  } catch {
    return null;
  }
  for (const project of projects) {
    const dir = join(root, project);
    let names: string[] = [];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      try {
        const st = await stat(join(dir, name));
        if (!best || st.mtimeMs > best.mtime) {
          best = { file: join(dir, name), mtime: st.mtimeMs, size: st.size };
        }
      } catch {
        // vanished — skip
      }
    }
  }
  return best;
}

/** Claude context windows: 200k, or 1M for the long-context variants. */
export function claudeContextWindow(model: string, used: number): number {
  if (/\[1m\]|-1m\b/i.test(model)) return 1_000_000;
  return used > 200_000 ? 1_000_000 : 200_000;
}

/** Pure: last assistant usage of a transcript tail → context meter. */
export function parseClaudeTail(text: string): FuelReport["claude"] | null {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
    let j: any;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    if (j?.type !== "assistant") continue;
    const u = j?.message?.usage;
    if (!u) continue;
    const used =
      (Number(u.input_tokens) || 0) +
      (Number(u.cache_creation_input_tokens) || 0) +
      (Number(u.cache_read_input_tokens) || 0);
    if (used <= 0) continue;
    const win = claudeContextWindow(String(j?.message?.model || ""), used);
    const pct = clampPct((used / win) * 100);
    if (pct === null) continue;
    return { context: { pct }, at: Date.parse(j.timestamp) || Date.now() };
  }
  return null;
}

let cache: FuelReport | null = null;
let inflight: Promise<FuelReport> | null = null;

async function collect(): Promise<FuelReport> {
  const now = Date.now();
  const report: FuelReport = { updatedAt: now };
  try {
    const roll = await newestCodexRollout();
    if (roll && now - roll.mtime < STALE_MS) {
      const parsed = parseCodexTail(await readTail(roll.file, roll.size));
      if (parsed) report.codex = parsed;
    }
  } catch {
    // unreadable — no Codex meter
  }
  try {
    const tr = await newestClaudeTranscript();
    if (tr && now - tr.mtime < STALE_MS) {
      const parsed = parseClaudeTail(await readTail(tr.file, tr.size));
      if (parsed) report.claude = parsed;
    }
  } catch {
    // unreadable — no Claude meter
  }
  return ageFuel(report, now);
}

/** Cached fuel report; refreshes in the background after FUEL_TTL_MS. */
export function getFuel(): FuelReport | null {
  const stale = !cache || Date.now() - cache.updatedAt > FUEL_TTL_MS;
  if (stale && !inflight) {
    inflight = collect()
      .then((r) => (cache = r))
      .catch(() => cache ?? { updatedAt: Date.now() })
      .finally(() => {
        inflight = null;
      });
  }
  return cache;
}

/** Test seam. */
export async function refreshFuelNow(): Promise<FuelReport> {
  cache = await collect();
  return cache;
}
