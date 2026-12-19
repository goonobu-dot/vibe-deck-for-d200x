/**
 * The mixed board — every tool's sessions on ONE row of five lanes.
 *
 * Agents now run on their own (auto modes), so the operator's job moved from
 * "approve" to "supervise": notice what needs you, check finished work, send
 * the next instruction. Switching tools to look is the wrong shape for that;
 * all four tools share the top row instead, and the card's tool tag says
 * which is which.
 *
 * Lane rules
 *   - "Needs me" (question, error, unread finish) and running work are ALWAYS
 *     visible when they fit in five lanes; idle sessions fill what is left.
 *   - Positions are sticky: a session keeps its key while it stays on the
 *     board. Re-sorting on every change made cards slide sideways, which read
 *     as the deck misbehaving (fixed once already in slots.ts).
 *
 * Read receipts live here (not in the plugin) so the ranking knows which
 * finishes are unread.
 */
import type { AgentState, FocusAction, ToolId } from "../types.js";

export const BOARD_LANES = 5;
/** A finish older than this, still unread, is "done_old" (dark green). */
export const DONE_OLD_AFTER_MS = 90_000;

export type BoardState = Exclude<AgentState, "empty"> | "done_old";

export interface BoardEntry {
  tool: ToolId;
  id: string;
  title: string;
  /** Raw adapter state (after hook events). */
  state: Exclude<AgentState, "empty">;
  updatedAt: number;
  focusAction?: FocusAction;
  detail?: string;
}

export interface BoardLane {
  slot: number;
  tool: ToolId | null;
  id: string;
  title: string;
  state: BoardState | "empty";
  updatedAt: number;
  focusAction?: FocusAction;
  detail?: string;
}

export interface InboxItem {
  tool: ToolId;
  id: string;
  title: string;
  state: BoardState;
  updatedAt: number;
  focusAction?: FocusAction;
}

export interface InboxSummary {
  count: number;
  needsInput: number;
  error: number;
  done: number;
  next: InboxItem | null;
  items: InboxItem[];
}

const SEP = "\u001f";
const keyOf = (tool: string, id: string) => `${tool}${SEP}${id}`;

// --- read receipts ------------------------------------------------------------

const acks = new Map<string, number>();

export function ackSession(tool: ToolId, id: string, at: number = Date.now()): void {
  acks.set(keyOf(tool, id), at);
}

export function ackAt(tool: ToolId, id: string): number | undefined {
  return acks.get(keyOf(tool, id));
}

/** Pure: display state. Only `done` is transformed (read → idle, old → done_old). */
export function effectiveState(
  state: BoardEntry["state"],
  updatedAt: number,
  ack: number | undefined,
  now: number,
): BoardState {
  if (state !== "done") return state;
  if (Number.isFinite(ack) && updatedAt <= (ack as number)) return "idle";
  if (now - updatedAt > DONE_OLD_AFTER_MS) return "done_old";
  return "done";
}

const RANK: Record<BoardState, number> = {
  needs_input: 0,
  error: 1,
  done: 2,
  done_old: 2,
  thinking: 3,
  idle: 4,
};

export function needsMe(state: BoardState | "empty"): boolean {
  return state === "needs_input" || state === "error" || state === "done" || state === "done_old";
}

// --- sticky lanes ---------------------------------------------------------------

const sticky = new Map<string, number>(); // tool␟id -> lane 1..5

/** Test seam. */
export function resetBoard(): void {
  sticky.clear();
  acks.clear();
}

type Ranked = BoardEntry & { shown: BoardState; key: string };

/**
 * Pick the five sessions to show and give each a lane. Pure apart from the
 * sticky lane table it maintains.
 */
export function assignMixedLanes(
  entries: BoardEntry[],
  now: number = Date.now(),
  lanes: number = BOARD_LANES,
): BoardLane[] {
  const ranked: Ranked[] = entries.map((e) => ({
    ...e,
    key: keyOf(e.tool, e.id),
    shown: effectiveState(e.state, e.updatedAt, ackAt(e.tool, e.id), now),
  }));
  ranked.sort((a, b) => {
    const r = RANK[a.shown] - RANK[b.shown];
    if (r !== 0) return r;
    // Within a rank, a session that already holds a lane keeps it.
    const sa = sticky.has(a.key) ? 0 : 1;
    const sb = sticky.has(b.key) ? 0 : 1;
    if (sa !== sb) return sa - sb;
    return b.updatedAt - a.updatedAt;
  });
  const picked = ranked.slice(0, lanes);
  const present = new Set(picked.map((p) => p.key));
  for (const k of [...sticky.keys()]) if (!present.has(k)) sticky.delete(k);

  const bySlot = new Map<number, Ranked>();
  const homeless: Ranked[] = [];
  for (const p of picked) {
    const s = sticky.get(p.key);
    if (s && s <= lanes && !bySlot.has(s)) bySlot.set(s, p);
    else homeless.push(p);
  }
  for (const p of homeless) {
    for (let s = 1; s <= lanes; s += 1) {
      if (bySlot.has(s)) continue;
      bySlot.set(s, p);
      sticky.set(p.key, s);
      break;
    }
  }

  const out: BoardLane[] = [];
  for (let s = 1; s <= lanes; s += 1) {
    const p = bySlot.get(s);
    if (!p) {
      out.push({ slot: s, tool: null, id: `ready-${s}`, title: "", state: "empty", updatedAt: now });
      continue;
    }
    out.push({
      slot: s,
      tool: p.tool,
      id: p.id,
      title: p.title,
      state: p.shown,
      updatedAt: p.updatedAt,
      ...(p.focusAction ? { focusAction: p.focusAction } : {}),
      ...(p.detail && p.shown === "needs_input" ? { detail: p.detail } : {}),
    });
  }
  return out;
}

/**
 * Everything waiting on the operator, in the order the Inbox key walks it:
 * questions first, then errors, then unread finishes — oldest first in each.
 */
export function buildInbox(entries: BoardEntry[], now: number = Date.now()): InboxSummary {
  const items: InboxItem[] = [];
  for (const e of entries) {
    const shown = effectiveState(e.state, e.updatedAt, ackAt(e.tool, e.id), now);
    if (!needsMe(shown)) continue;
    items.push({
      tool: e.tool,
      id: e.id,
      title: e.title,
      state: shown,
      updatedAt: e.updatedAt,
      ...(e.focusAction ? { focusAction: e.focusAction } : {}),
    });
  }
  items.sort((a, b) => RANK[a.state] - RANK[b.state] || a.updatedAt - b.updatedAt);
  return {
    count: items.length,
    needsInput: items.filter((i) => i.state === "needs_input").length,
    error: items.filter((i) => i.state === "error").length,
    done: items.filter((i) => i.state === "done" || i.state === "done_old").length,
    next: items[0] ?? null,
    items: items.slice(0, 20),
  };
}

/** Forget read receipts of sessions that are gone (bounded memory). */
export function pruneAcks(entries: BoardEntry[]): void {
  const live = new Set(entries.map((e) => keyOf(e.tool, e.id)));
  for (const k of [...acks.keys()]) if (!live.has(k)) acks.delete(k);
}
