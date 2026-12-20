/**
 * Night mode — the deck goes dark except for what needs the operator.
 *
 * On when any of:
 *   - manual override = "on"  (POST /night?mode=on; "off" forces day, "auto" clears)
 *   - `quiet.py on` is guarding (pid file ~/.quiet-mode/pid points at a live
 *     quiet.py process) and settings.night.followQuiet is true (opt-in:
 *     quiet.py also guards the screen for 12–24 h during the day while the
 *     user works remotely, so it is not a reliable "night" signal — 2026-12-20)
 *   - local time is inside settings.night.start..end (wraps past midnight)
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadSettings, type NightSettings } from "./settings.js";

export type NightMode = "auto" | "on" | "off";

export interface NightReport {
  night: boolean;
  reason: "manual" | "quiet" | "schedule" | "day";
  mode: NightMode;
}

let mode: NightMode = "auto";

export function setNightMode(m: NightMode): NightMode {
  mode = m;
  return mode;
}

export function getNightMode(): NightMode {
  return mode;
}

function minutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

/** Pure: is `now` (local) inside start..end? start > end wraps midnight. */
export function inWindow(now: Date, start?: string, end?: string): boolean {
  if (!start || !end) return false;
  const s = minutes(start);
  const e = minutes(end);
  if (s === e) return false;
  const t = now.getHours() * 60 + now.getMinutes();
  return s < e ? t >= s && t < e : t >= s || t < e;
}

function quietPidFile(): string {
  return process.env.VIBE_DECK_QUIET_PID || join(homedir(), ".quiet-mode", "pid");
}

const QUIET_TTL_MS = 10_000;
let quietCache: { at: number; on: boolean } | null = null;

/** Same liveness rule as quiet.py's own `running()`: live pid AND it is quiet.py. */
export function quietGuarding(): boolean {
  if (quietCache && Date.now() - quietCache.at < QUIET_TTL_MS) return quietCache.on;
  let on = false;
  try {
    const pid = Number(readFileSync(quietPidFile(), "utf8").trim());
    if (Number.isInteger(pid) && pid > 1) {
      process.kill(pid, 0); // throws when gone
      const cmd = execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
        timeout: 1000,
      }).toString();
      on = cmd.includes("quiet.py");
    }
  } catch {
    on = false;
  }
  quietCache = { at: Date.now(), on };
  return on;
}

export function evaluateNight(
  now: Date,
  settings: NightSettings,
  manual: NightMode,
  quiet: () => boolean,
): NightReport {
  if (manual === "on") return { night: true, reason: "manual", mode: manual };
  if (manual === "off") return { night: false, reason: "day", mode: manual };
  if (settings.followQuiet === true && quiet()) {
    return { night: true, reason: "quiet", mode: manual };
  }
  if (inWindow(now, settings.start, settings.end)) {
    return { night: true, reason: "schedule", mode: manual };
  }
  return { night: false, reason: "day", mode: manual };
}

export function getNight(): NightReport {
  return evaluateNight(new Date(), loadSettings().night, mode, quietGuarding);
}

/** Test seam. */
export function resetNight(): void {
  mode = "auto";
  quietCache = null;
}
