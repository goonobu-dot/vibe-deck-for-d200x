/**
 * Automation health — are the background jobs the operator relies on still
 * alive? Born from a real incident: a weekly cloud job vanished and nobody
 * noticed for two months. Checks come from settings.json (defaults in
 * settings.ts) and are strictly read-only:
 *
 *   launchd   : `launchctl list` (no args) — running = has a PID,
 *               exit0 = last exit status 0
 *   dated-log : newest `- YYYY-MM-DD` line of a log file is recent enough
 *   file-age  : a file's mtime is recent enough
 *
 * No user-supplied command is ever executed.
 */
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { expandHome, loadSettings, type HealthCheck } from "./settings.js";

export interface HealthResult {
  name: string;
  ok: boolean;
  reason: string;
}

export interface HealthReport {
  ok: boolean;
  total: number;
  failing: HealthResult[];
  results: HealthResult[];
  updatedAt: number;
}

const HEALTH_TTL_MS = 30_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export type LaunchdEntry = { pid: number | null; status: number | null };

/** Pure: parse `launchctl list` output into label → {pid, status}. */
export function parseLaunchctlList(text: string): Map<string, LaunchdEntry> {
  const out = new Map<string, LaunchdEntry>();
  for (const line of text.split("\n").slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const [pidS, statusS, label] = parts;
    const pid = /^\d+$/.test(pidS) ? Number(pidS) : null;
    const status = /^-?\d+$/.test(statusS) ? Number(statusS) : null;
    out.set(label, { pid, status });
  }
  return out;
}

function launchctlList(): Promise<string> {
  return new Promise((resolve) => {
    execFile("launchctl", ["list"], { timeout: 3000 }, (err, stdout) => {
      resolve(err ? "" : String(stdout));
    });
  });
}

/** Pure: evaluate a launchd check against the parsed table. */
export function evalLaunchd(
  check: Extract<HealthCheck, { type: "launchd" }>,
  table: Map<string, LaunchdEntry>,
): HealthResult {
  const e = table.get(check.label);
  if (!e) return { name: check.name, ok: false, reason: "not loaded" };
  if ((check.expect ?? "running") === "running") {
    return e.pid
      ? { name: check.name, ok: true, reason: `pid ${e.pid}` }
      : { name: check.name, ok: false, reason: `stopped (exit ${e.status ?? "?"})` };
  }
  return e.status === 0 || e.pid
    ? { name: check.name, ok: true, reason: "exit 0" }
    : { name: check.name, ok: false, reason: `exit ${e.status ?? "?"}` };
}

/** Pure: newest date matched by the pattern (default `- YYYY-MM-DD` lines). */
export function newestDate(text: string, pattern?: string): number | null {
  let re: RegExp;
  try {
    re = new RegExp(pattern || "^- (\\d{4}-\\d{2}-\\d{2})", "gm");
  } catch {
    return null;
  }
  let best: number | null = null;
  for (const m of text.matchAll(re)) {
    const t = Date.parse(`${m[1]}T00:00:00`);
    if (Number.isFinite(t) && (best === null || t > best)) best = t;
  }
  return best;
}

function days(ms: number): number {
  return Math.floor(ms / DAY_MS);
}

async function runCheck(
  check: HealthCheck,
  table: () => Promise<Map<string, LaunchdEntry>>,
  now: number,
): Promise<HealthResult> {
  try {
    if (check.type === "launchd") return evalLaunchd(check, await table());
    if (check.type === "dated-log") {
      const text = await readFile(expandHome(check.path), "utf8");
      const at = newestDate(text, check.pattern);
      if (at === null) return { name: check.name, ok: false, reason: "no dated entry" };
      const age = now - at;
      return age <= check.maxAgeDays * DAY_MS
        ? { name: check.name, ok: true, reason: `${days(age)}d ago` }
        : { name: check.name, ok: false, reason: `${days(age)}d ago` };
    }
    const st = await stat(expandHome(check.path));
    const age = now - st.mtimeMs;
    const hours = Math.floor(age / 3_600_000);
    return age <= check.maxAgeHours * 3_600_000
      ? { name: check.name, ok: true, reason: `${hours}h ago` }
      : { name: check.name, ok: false, reason: `${hours}h ago` };
  } catch {
    return { name: check.name, ok: false, reason: "missing" };
  }
}

export async function runHealth(
  checks: HealthCheck[] = loadSettings().health,
  now: number = Date.now(),
): Promise<HealthReport> {
  let tablePromise: Promise<Map<string, LaunchdEntry>> | null = null;
  const table = () => (tablePromise ??= launchctlList().then(parseLaunchctlList));
  const results = await Promise.all(checks.map((c) => runCheck(c, table, now)));
  const failing = results.filter((r) => !r.ok);
  return { ok: failing.length === 0, total: results.length, failing, results, updatedAt: now };
}

let cache: HealthReport | null = null;
let inflight: Promise<unknown> | null = null;

/** Cached report; refreshed in the background every HEALTH_TTL_MS. */
export function getHealth(): HealthReport | null {
  const stale = !cache || Date.now() - cache.updatedAt > HEALTH_TTL_MS;
  if (stale && !inflight) {
    inflight = runHealth()
      .then((r) => (cache = r))
      .catch(() => undefined)
      .finally(() => {
        inflight = null;
      });
  }
  return cache;
}

/** Force the next getHealth() to re-run (Health key press). */
export function invalidateHealth(): void {
  if (cache) cache = { ...cache, updatedAt: 0 };
}
