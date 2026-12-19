/**
 * Deck state — the ONE active tool the deck is driving, plus a tiny event
 * stream the Studio plugin long-polls.
 *
 * Why this exists: Ulanzi Studio has no API to switch profiles, so switching
 * tools used to mean "write CurrentProfile + relaunch Studio" (~10 s of dead
 * deck per tick). Now there is a single tool-agnostic profile and the plugin
 * re-targets every key in place when the active tool changes here.
 *
 * Events (monotonic seq, kept in a short ring):
 *   { seq, type: "tool", tool }          active tool changed
 *   { seq, type: "dial", action, tool }  a dial gesture to run for that tool
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const TOOL_RING = ["claude", "codex", "cursor", "gemini"] as const;
export type DeckTool = (typeof TOOL_RING)[number];

/** Dial gestures the dial-hotkeys resident may forward (allowlist). */
export const DIAL_ACTIONS = [
  "tool_press",
  "session_prev",
  "session_next",
  "session_press",
] as const;
export type DialAction = (typeof DIAL_ACTIONS)[number];

export type DeckEvent =
  | { seq: number; at: number; type: "tool"; tool: DeckTool; quiet?: boolean }
  | { seq: number; at: number; type: "dial"; action: DialAction; tool: DeckTool };

const MAX_EVENTS = 64;
/** Long-poll ceiling; the plugin re-polls right away. */
export const WAIT_MAX_MS = 25_000;

export function statePath(): string {
  return (
    process.env.VIBE_DECK_STATE ||
    join(homedir(), "Library/Application Support/Vibe Deck/state.json")
  );
}

export function isDeckTool(v: unknown): v is DeckTool {
  return typeof v === "string" && (TOOL_RING as readonly string[]).includes(v);
}

export function isDialAction(v: unknown): v is DialAction {
  return typeof v === "string" && (DIAL_ACTIONS as readonly string[]).includes(v);
}

function loadTool(): DeckTool {
  try {
    const j = JSON.parse(readFileSync(statePath(), "utf8")) as { tool?: unknown };
    if (isDeckTool(j.tool)) return j.tool;
  } catch {
    // first run / unreadable — fall through
  }
  return "claude";
}

function saveTool(tool: DeckTool): void {
  const file = statePath();
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify({ tool })}\n`);
    renameSync(tmp, file);
  } catch (err) {
    process.stderr.write(
      `[vibe-deck-bridge] could not persist active tool: ${String(err)}\n`,
    );
  }
}

let activeTool: DeckTool = loadTool();
let seq = 0;
const events: DeckEvent[] = [];
type Waiter = { after: number; resolve: () => void; timer: NodeJS.Timeout };
const waiters = new Set<Waiter>();

function push(ev: DeckEvent): void {
  events.push(ev);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  for (const w of [...waiters]) {
    if (ev.seq > w.after) {
      clearTimeout(w.timer);
      waiters.delete(w);
      w.resolve();
    }
  }
}

export function getActiveTool(): DeckTool {
  return activeTool;
}

export function snapshot(): { tool: DeckTool; seq: number; ring: readonly string[] } {
  return { tool: activeTool, seq, ring: TOOL_RING };
}

/**
 * `quiet`: the switch came from pressing a lane / the Inbox key (the operator
 * picked a session, the controls just follow it) — the plugin repaints the
 * control keys without the badge splash.
 */
export function setActiveTool(
  tool: DeckTool,
  opts: { quiet?: boolean } = {},
): DeckTool {
  if (tool !== activeTool) {
    activeTool = tool;
    saveTool(tool);
  }
  // Always emit, even for a no-op set: the plugin uses it to re-sync.
  push({
    seq: ++seq,
    at: Date.now(),
    type: "tool",
    tool,
    ...(opts.quiet ? { quiet: true } : {}),
  });
  return activeTool;
}

export function cycleTool(direction: "prev" | "next"): DeckTool {
  const idx = TOOL_RING.indexOf(activeTool);
  const step = direction === "prev" ? -1 : 1;
  const next = TOOL_RING[(idx + step + TOOL_RING.length) % TOOL_RING.length];
  return setActiveTool(next);
}

export function queueDial(action: DialAction): DeckEvent {
  const ev: DeckEvent = {
    seq: ++seq,
    at: Date.now(),
    type: "dial",
    action,
    tool: activeTool,
  };
  push(ev);
  return ev;
}

/** Events strictly after `after`. A stale cursor (bridge restarted) gets none. */
export function eventsAfter(after: number): DeckEvent[] {
  if (after > seq) return [];
  return events.filter((e) => e.seq > after);
}

/**
 * Resolve once there is an event after `after`, or after `timeoutMs`.
 * Returns immediately when one is already waiting or the cursor is stale.
 */
export function waitForEvents(after: number, timeoutMs: number): Promise<void> {
  if (after > seq || events.some((e) => e.seq > after)) return Promise.resolve();
  return new Promise((resolve) => {
    const w: Waiter = {
      after,
      resolve,
      timer: setTimeout(() => {
        waiters.delete(w);
        resolve();
      }, Math.max(0, Math.min(timeoutMs, WAIT_MAX_MS))),
    };
    waiters.add(w);
  });
}

/** Test seam. */
export function resetDeck(tool: DeckTool = "claude"): void {
  activeTool = tool;
  seq = 0;
  events.length = 0;
  for (const w of waiters) {
    clearTimeout(w.timer);
    w.resolve();
  }
  waiters.clear();
}
