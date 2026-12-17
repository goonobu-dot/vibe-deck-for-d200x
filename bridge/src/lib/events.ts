import type { ToolId } from "../types.js";

/** Minimal shape applyEvents needs — satisfied by both RawAgent and AgentSnapshot. */
export interface EventTarget {
  id: string;
  state: string;
  updatedAt: number;
}

/**
 * Push-style state events from tool hooks (e.g. Claude Code Notification /
 * Stop hooks). Transcript inference cannot distinguish "about to run a tool"
 * from "waiting for permission to run it" — the hook can, so a fresh event
 * overrides the inferred state for its session.
 */

type ToolEvent = {
  state: "needs_input" | "done";
  at: number;
  sessionId: string;
};

const TTL_MS = 10 * 60 * 1000;
/** Adapter activity newer than the event by this margin supersedes it. */
const SUPERSEDE_MS = 2000;

const events = new Map<ToolId, ToolEvent[]>();

/** Test seam. */
export function resetEvents(): void {
  events.clear();
}

export function recordEvent(
  tool: ToolId,
  state: ToolEvent["state"],
  sessionId: string,
): void {
  // An event without a session id cannot be tied to anything — never store it.
  if (!sessionId) return;
  const list = events.get(tool) ?? [];
  const kept = list.filter(
    (e) => e.sessionId !== sessionId && Date.now() - e.at < TTL_MS,
  );
  kept.push({ state, at: Date.now(), sessionId });
  events.set(tool, kept);
}

/** The id itself, or a transcript path whose file name is exactly the id. */
function matchesSession(agentId: string, sessionId: string): boolean {
  if (agentId === sessionId) return true;
  const base = agentId.split("/").pop() ?? "";
  return base === sessionId || base === `${sessionId}.jsonl`;
}

/** Mutates agent states where a live hook event outranks inference. */
export function applyEvents(tool: ToolId, agents: EventTarget[]): void {
  const list = events.get(tool);
  if (!list?.length) return;
  const now = Date.now();
  const live: ToolEvent[] = [];
  for (const ev of list) {
    if (now - ev.at >= TTL_MS) continue;
    // Exact match only: a substring match painted unrelated sessions.
    const agent = agents.find((a) => matchesSession(String(a.id), ev.sessionId));
    if (!agent) {
      live.push(ev);
      continue;
    }
    if (agent.updatedAt > ev.at + SUPERSEDE_MS) {
      // The session moved on after the event — inference wins again.
      continue;
    }
    // A Stop hook fires when the main loop finishes, but background
    // subagents may still be running; never paint those green.
    if (ev.state === "done" && agent.state === "thinking") {
      live.push(ev);
      continue;
    }
    if (agent.state !== "error") agent.state = ev.state;
    live.push(ev);
  }
  events.set(tool, live);
}
