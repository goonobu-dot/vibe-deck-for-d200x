/**
 * Optional user settings: `settings.json` next to state.json
 * (~/Library/Application Support/Vibe Deck/settings.json, or the folder of
 * VIBE_DECK_STATE). Every field is optional; a missing or broken file means
 * defaults. Re-read when the file's mtime changes — no restart needed.
 *
 * {
 *   "night":  { "start": "23:00", "end": "07:00", "followQuiet": false },
 *   "health": [
 *     { "name": "Dial keys", "type": "launchd", "label": "com.vibe.deck.dialhotkeys", "expect": "running" },
 *     { "name": "Weekly", "type": "dated-log", "path": "~/x/log.md", "maxAgeDays": 14 },
 *     { "name": "Backup", "type": "file-age", "path": "~/backup/last", "maxAgeHours": 26 }
 *   ]
 * }
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { statePath } from "./deck.js";

export type HealthCheck =
  | { name: string; type: "launchd"; label: string; expect?: "running" | "exit0" }
  | { name: string; type: "dated-log"; path: string; maxAgeDays: number; pattern?: string }
  | { name: string; type: "file-age"; path: string; maxAgeHours: number };

export interface NightSettings {
  /** "HH:MM" local time; start > end wraps past midnight. Omit both = no schedule. */
  start?: string;
  end?: string;
  /** Night mode while `quiet.py on` is guarding (default true). */
  followQuiet?: boolean;
}

export interface DeckSettings {
  night: NightSettings;
  health: HealthCheck[];
}

export const DEFAULT_HEALTH: HealthCheck[] = [
  {
    name: "Dial keys",
    type: "launchd",
    label: "com.vibe.deck.dialhotkeys",
    expect: "running",
  },
  {
    name: "Weekly brain",
    type: "dated-log",
    path: "~/Projects/second-brain/ledger/curation-log.md",
    maxAgeDays: 14,
  },
];

export const DEFAULT_SETTINGS: DeckSettings = {
  night: { followQuiet: false },
  health: DEFAULT_HEALTH,
};

export function settingsPath(): string {
  return process.env.VIBE_DECK_SETTINGS || join(dirname(statePath()), "settings.json");
}

export function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

const NAME_MAX = 24;

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

/** Validate one check; anything malformed is dropped (never crashes the bridge). */
export function parseCheck(raw: unknown): HealthCheck | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const name = str(r.name)?.slice(0, NAME_MAX);
  if (!name) return null;
  if (r.type === "launchd") {
    const label = str(r.label);
    if (!label || !/^[A-Za-z0-9._-]{1,128}$/.test(label)) return null;
    const expect = r.expect === "exit0" ? "exit0" : "running";
    return { name, type: "launchd", label, expect };
  }
  if (r.type === "dated-log") {
    const path = str(r.path);
    const maxAgeDays = num(r.maxAgeDays);
    if (!path || !maxAgeDays) return null;
    const pattern = str(r.pattern) ?? undefined;
    return { name, type: "dated-log", path, maxAgeDays, ...(pattern ? { pattern } : {}) };
  }
  if (r.type === "file-age") {
    const path = str(r.path);
    const maxAgeHours = num(r.maxAgeHours);
    if (!path || !maxAgeHours) return null;
    return { name, type: "file-age", path, maxAgeHours };
  }
  return null;
}

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export function parseSettings(raw: unknown): DeckSettings {
  const out: DeckSettings = {
    night: { ...DEFAULT_SETTINGS.night },
    health: [...DEFAULT_HEALTH],
  };
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;
  if (r.night && typeof r.night === "object") {
    const n = r.night as Record<string, unknown>;
    const start = str(n.start);
    const end = str(n.end);
    if (start && end && HHMM.test(start) && HHMM.test(end)) {
      out.night.start = start;
      out.night.end = end;
    }
    if (typeof n.followQuiet === "boolean") out.night.followQuiet = n.followQuiet;
  }
  if (Array.isArray(r.health)) {
    out.health = r.health
      .slice(0, 12)
      .map(parseCheck)
      .filter((c): c is HealthCheck => c !== null);
  }
  return out;
}

let cache: { mtime: number; value: DeckSettings } | null = null;

export function loadSettings(): DeckSettings {
  const file = settingsPath();
  let mtime = -1;
  try {
    mtime = statSync(file).mtimeMs;
  } catch {
    mtime = -1; // no file → defaults
  }
  if (cache && cache.mtime === mtime) return cache.value;
  let value = parseSettings(null);
  if (mtime >= 0) {
    try {
      value = parseSettings(JSON.parse(readFileSync(file, "utf8")));
    } catch (err) {
      process.stderr.write(
        `[vibe-deck-bridge] settings.json unreadable, using defaults: ${String(err)}\n`,
      );
    }
  }
  cache = { mtime, value };
  return value;
}

/** Test seam. */
export function resetSettingsCache(): void {
  cache = null;
}
