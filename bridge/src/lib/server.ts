import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { collectTool } from "../adapters/index.js";
import type { AdapterResult } from "../adapters/types.js";
import type {
  AgentSnapshot,
  RawAgent,
  StatusPayload,
  ToolId,
} from "../types.js";
import { demoAgents } from "./demo.js";
import { assignSlots } from "./slots.js";
import { getCachedStatus, invalidateStatus, setCachedStatus } from "./cache.js";
import {
  cycleTool,
  eventsAfter,
  isDeckTool,
  isDialAction,
  queueDial,
  setActiveTool,
  snapshot,
  waitForEvents,
  WAIT_MAX_MS,
} from "./deck.js";
import { DASHBOARD_HTML } from "./dashboard.js";
import { applyEvents, recordEvent } from "./events.js";
import {
  ackSession,
  assignMixedLanes,
  type BoardEntry,
  buildInbox,
  pruneAcks,
} from "./board.js";
import { getFuel } from "./fuel.js";
import { getHealth, invalidateHealth } from "./health.js";
import { getPlan, requestPlanRefresh } from "./plan.js";
import { getNight, setNightMode } from "./night.js";
import { getActiveTool } from "./deck.js";

const TOOLS = new Set<ToolId>(["claude", "codex", "cursor", "gemini"]);
/** Background refresh cadence: keeps /status a pure cache read. */
const REFRESH_MS = 700;
/** Cache life must outlast the refresh loop, otherwise every poll misses. */
const STATUS_TTL_MS = 1500;
/** A wedged collector must not wedge the whole HTTP server (seen after
 * multi-day uptime across sleep/wake): cap each wait and fall back. */
const COLLECT_TIMEOUT_MS = 4000;
/** One collection stuck this long = the process is wedged: exit and let the
 * LaunchAgent (KeepAlive) restart it. */
export const COLLECT_HANG_EXIT_MS = 30_000;
/** Cache older than this is reported as degraded (but still served). */
const STALE_OK_MS = 5000;
/** Cold start only — stay under the plugin's own 2s fetch timeout. */
const FIRST_COLLECT_WAIT_MS = 1500;

/** Header every state-changing request must carry. Browsers cannot attach a
 * custom header to a cross-origin request without a CORS preflight, which
 * this server never grants. */
export const GUARD_HEADER = "x-vibe-deck";
const SESSION_RE = /^[A-Za-z0-9-]{1,128}$/;
/** Board ids can be transcript paths; they are only ever compared, never used. */
const BOARD_ID_MAX = 1024;

const lastGood = new Map<ToolId, StatusPayload>();
/** Last raw adapter output per tool, so a hook event can be re-applied
 * immediately without waiting for the next collection. */
const lastRaw = new Map<
  ToolId,
  { agents: RawAgent[]; health: AdapterResult["health"]; note?: string }
>();

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

function sendJson(
  res: ServerResponse,
  code: number,
  body: unknown,
  extra: Record<string, string> = {},
): void {
  const data = JSON.stringify(body);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    // No Access-Control-Allow-Origin: no other origin may read the API.
    ...extra,
  });
  res.end(data);
}

function parseTool(url: URL): ToolId {
  const tool = (url.searchParams.get("tool") || "codex") as ToolId;
  return TOOLS.has(tool) ? tool : "codex";
}

/**
 * Hook events first, lane assignment second: a session turned orange by a
 * hook must already be orange when lanes are ranked, otherwise it can stay
 * parked on an invisible slot (6-8).
 */
export function finalizeAgents(
  tool: ToolId,
  raw: RawAgent[],
  opts: { prioritize?: boolean } = {},
): AgentSnapshot[] {
  const copy = raw.map((a) => ({ ...a }));
  applyEvents(tool, copy);
  return assignSlots(copy, undefined, {
    prioritize: opts.prioritize !== false,
    tool,
  });
}

function publish(
  tool: ToolId,
  raw: { agents: RawAgent[]; health: AdapterResult["health"]; note?: string },
): StatusPayload {
  const payload: StatusPayload = {
    tool,
    bridge: raw.health,
    agents: finalizeAgents(tool, raw.agents),
    updatedAt: Date.now(),
    note: raw.note,
  };
  setCachedStatus(tool, payload);
  lastGood.set(tool, payload);
  return payload;
}

/** Re-run event application + lane assignment on the last collected data. */
function rebuildFromRaw(tool: ToolId): void {
  const raw = lastRaw.get(tool);
  if (raw) publish(tool, raw);
}

/**
 * Generation tracking: ONE real collection per tool at a time. The entry is
 * removed only when the collector itself settles — a timeout on the waiting
 * side never frees the slot, so hung collections cannot pile up.
 */
type Running = { startedAt: number; promise: Promise<StatusPayload | null> };
const running = new Map<ToolId, Running>();

function startRefresh(tool: ToolId): Running {
  const existing = running.get(tool);
  if (existing) return existing;
  const promise = (async () => {
    try {
      const result = await collectTool(tool);
      lastRaw.set(tool, {
        agents: result.agents,
        health: result.health,
        note: result.note,
      });
      return publish(tool, lastRaw.get(tool)!);
    } catch {
      return null;
    }
  })();
  const entry: Running = { startedAt: Date.now(), promise };
  running.set(tool, entry);
  void promise.finally(() => {
    if (running.get(tool) === entry) running.delete(tool);
  });
  return entry;
}

function refresh(tool: ToolId): Promise<StatusPayload | null> {
  return startRefresh(tool).promise;
}

/** Test seam: how many collections are in flight. */
export function runningCollections(): number {
  return running.size;
}

/**
 * Exit the process if any collection has been running too long. Returns the
 * tool that hung (after calling `onHang`), or null.
 */
export function checkCollectWatchdog(
  now: number = Date.now(),
  hangMs: number = COLLECT_HANG_EXIT_MS,
  onHang: (tool: ToolId, ageMs: number) => void = (tool, ageMs) => {
    process.stderr.write(
      `[vibe-deck-bridge] collector "${tool}" hung for ${Math.round(ageMs / 1000)}s — exiting so the LaunchAgent restarts us\n`,
    );
    process.exit(1);
  },
): ToolId | null {
  for (const [tool, entry] of running) {
    const age = now - entry.startedAt;
    if (age >= hangMs) {
      onHang(tool, age);
      return tool;
    }
  }
  return null;
}

/**
 * Serve from cache only; collection belongs to the refresh loop. A wedged
 * collector must never make the deck wait — the plugin gives up after 2s.
 */
export async function buildStatus(tool: ToolId): Promise<StatusPayload> {
  if (process.env.VIBE_DECK_DEMO === "1") {
    const demo = demoAgents(tool);
    return {
      tool,
      bridge: demo.health,
      agents: assignSlots(demo.agents, undefined, { prioritize: false }),
      updatedAt: Date.now(),
      note: demo.note,
    };
  }

  const cached = getCachedStatus(tool, STATUS_TTL_MS);
  if (cached) return cached;

  const stale = lastGood.get(tool);
  if (stale) {
    const ageMs = Date.now() - stale.updatedAt;
    if (ageMs < STALE_OK_MS) return stale;
    return {
      ...stale,
      bridge: "degraded",
      note: `collector slow (${Math.round(ageMs / 1000)}s stale) — last known state`,
    };
  }

  // Cold start only: wait for the (loop-started) collection, but never
  // longer than the plugin's own timeout.
  const fresh = await withTimeout(refresh(tool), FIRST_COLLECT_WAIT_MS);
  return (
    fresh ?? {
      tool,
      bridge: "degraded",
      agents: [],
      updatedAt: Date.now(),
      note: "collecting…",
    }
  );
}

/** Keep every tool's snapshot warm so /status is always a cache hit. */
export function startRefreshLoop(): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    if (process.env.VIBE_DECK_DEMO === "1") return;
    checkCollectWatchdog();
    for (const tool of TOOLS) void startRefresh(tool); // no-op while one is in flight
  }, REFRESH_MS);
  timer.unref?.();
  return timer;
}

// --- Mixed board (all tools on one row) ---------------------------------------

/** Every tool's sessions after hook events, flattened for the mixed board. */
export function boardEntries(): BoardEntry[] {
  const out: BoardEntry[] = [];
  for (const tool of TOOLS) {
    const raw =
      process.env.VIBE_DECK_DEMO === "1"
        ? { agents: demoAgents(tool).agents }
        : lastRaw.get(tool);
    if (!raw) continue;
    const copy = raw.agents.map((a) => ({ ...a }));
    applyEvents(tool, copy);
    for (const a of copy) {
      out.push({
        tool,
        id: a.id,
        title: a.title,
        state: a.state,
        updatedAt: a.updatedAt,
        ...(a.focusAction ? { focusAction: a.focusAction } : {}),
        ...(a.detail ? { detail: a.detail } : {}),
      });
    }
  }
  return out;
}

export function buildBoard(now: number = Date.now()) {
  const entries = boardEntries();
  pruneAcks(entries);
  const degraded = [...TOOLS].filter((t) => {
    const p = lastGood.get(t);
    return !p || p.bridge !== "ok";
  });
  return {
    tool: getActiveTool(),
    lanes: assignMixedLanes(entries, now),
    inbox: buildInbox(entries, now),
    fuel: getFuel(),
    plan: getPlan(now),
    health: getHealth(),
    night: getNight(),
    degraded,
    updatedAt: now,
  };
}

// --- HTTP surface -----------------------------------------------------------

type Route = { methods: string[]; mutating: boolean };

const ROUTES: Record<string, Route> = {
  "/health": { methods: ["GET"], mutating: false },
  "/dashboard": { methods: ["GET"], mutating: false },
  "/status": { methods: ["GET"], mutating: false },
  "/": { methods: ["GET"], mutating: false },
  "/deck": { methods: ["GET"], mutating: false },
  "/deck/wait": { methods: ["GET"], mutating: false },
  "/board": { methods: ["GET"], mutating: false },
  "/ack": { methods: ["POST"], mutating: true },
  "/night": { methods: ["POST"], mutating: true },
  "/health/recheck": { methods: ["POST"], mutating: true },
  "/plan/refresh": { methods: ["POST"], mutating: true },
  "/event": { methods: ["POST"], mutating: true },
  "/invalidate": { methods: ["POST"], mutating: true },
  "/tool/next": { methods: ["POST"], mutating: true },
  "/tool/prev": { methods: ["POST"], mutating: true },
  "/tool/set": { methods: ["POST"], mutating: true },
  // Legacy aliases (older dial-hotkeys builds) — same as /tool/next|prev.
  "/profile/next": { methods: ["POST"], mutating: true },
  "/profile/prev": { methods: ["POST"], mutating: true },
};

/** Host header must name this very server on loopback (DNS-rebinding guard). */
export function isAllowedHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const h = host.toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
}

function resolveRoute(url: URL): Route | null {
  const exact = ROUTES[url.pathname];
  if (exact) return exact;
  if (url.pathname.startsWith("/dial/")) {
    return { methods: ["POST"], mutating: true };
  }
  return null;
}

export function startServer(port: number): Server {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const actualPort = (server.address() as AddressInfo | null)?.port ?? port;
      if (!isAllowedHost(req.headers.host, actualPort)) {
        sendJson(res, 403, { error: "forbidden_host" });
        return;
      }
      const url = new URL(req.url || "/", `http://127.0.0.1:${actualPort}`);
      const method = req.method || "GET";
      const route = resolveRoute(url);
      if (!route) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      if (!route.methods.includes(method)) {
        sendJson(res, 405, { error: "method_not_allowed" }, {
          Allow: route.methods.join(", "),
        });
        return;
      }
      if (route.mutating && req.headers[GUARD_HEADER] !== "1") {
        sendJson(res, 403, { error: "missing_guard_header" });
        return;
      }

      switch (url.pathname) {
        case "/health":
          sendJson(res, 200, { ok: true, demo: process.env.VIBE_DECK_DEMO === "1" });
          return;
        case "/dashboard":
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(DASHBOARD_HTML);
          return;
        case "/status":
          sendJson(res, 200, await buildStatus(parseTool(url)));
          return;
        case "/event": {
          const tool = parseTool(url);
          const state = url.searchParams.get("state");
          const session = url.searchParams.get("session") || "";
          if (state !== "needs_input" && state !== "done") {
            sendJson(res, 400, { error: "bad_state" });
            return;
          }
          if (!SESSION_RE.test(session)) {
            sendJson(res, 400, { error: "bad_session" });
            return;
          }
          recordEvent(tool, state, session);
          invalidateStatus(tool);
          rebuildFromRaw(tool);
          sendJson(res, 200, { ok: true, tool, state });
          return;
        }
        case "/invalidate": {
          const tool = parseTool(url);
          invalidateStatus(tool);
          rebuildFromRaw(tool);
          sendJson(res, 200, { ok: true });
          return;
        }
        case "/tool/next":
        case "/tool/prev":
        case "/profile/next":
        case "/profile/prev": {
          const direction = url.pathname.endsWith("prev") ? "prev" : "next";
          const tool = cycleTool(direction);
          sendJson(res, 200, { ok: true, direction, tool });
          return;
        }
        case "/tool/set": {
          const tool = url.searchParams.get("tool");
          if (!isDeckTool(tool)) {
            sendJson(res, 400, { error: "bad_tool" });
            return;
          }
          const quiet = url.searchParams.get("quiet") === "1";
          sendJson(res, 200, { ok: true, tool: setActiveTool(tool, { quiet }) });
          return;
        }
        case "/board":
          sendJson(res, 200, buildBoard());
          return;
        case "/ack": {
          const tool = url.searchParams.get("tool");
          const id = url.searchParams.get("id") || "";
          if (!isDeckTool(tool)) {
            sendJson(res, 400, { error: "bad_tool" });
            return;
          }
          if (!id || id.length > BOARD_ID_MAX) {
            sendJson(res, 400, { error: "bad_id" });
            return;
          }
          // Only sessions the bridge actually knows can be marked read.
          if (!boardEntries().some((e) => e.tool === tool && e.id === id)) {
            sendJson(res, 404, { error: "unknown_session" });
            return;
          }
          ackSession(tool, id);
          sendJson(res, 200, { ok: true });
          return;
        }
        case "/night": {
          const mode = url.searchParams.get("mode");
          if (mode !== "on" && mode !== "off" && mode !== "auto") {
            sendJson(res, 400, { error: "bad_mode" });
            return;
          }
          setNightMode(mode);
          sendJson(res, 200, { ok: true, ...getNight() });
          return;
        }
        case "/health/recheck":
          invalidateHealth();
          getHealth();
          sendJson(res, 200, { ok: true });
          return;
        case "/plan/refresh":
          requestPlanRefresh();
          sendJson(res, 200, { ok: true });
          return;
        case "/deck":
          sendJson(res, 200, snapshot());
          return;
        case "/deck/wait": {
          const after = Number(url.searchParams.get("after") ?? "0");
          const timeout = Number(url.searchParams.get("timeout") ?? WAIT_MAX_MS);
          const cursor = Number.isFinite(after) ? Math.max(0, Math.floor(after)) : 0;
          await waitForEvents(cursor, Number.isFinite(timeout) ? timeout : WAIT_MAX_MS);
          sendJson(res, 200, { ...snapshot(), events: eventsAfter(cursor) });
          return;
        }
        case "/":
          sendJson(res, 200, {
            name: "vibe-deck-bridge",
            endpoints: [
              "GET /health",
              "GET /status?tool=codex|claude|cursor|gemini",
              "POST /event (X-Vibe-Deck: 1)",
              "GET /deck",
              "GET /board",
              "POST /ack?tool=<tool>&id=<session> (X-Vibe-Deck: 1)",
              "POST /night?mode=on|off|auto (X-Vibe-Deck: 1)",
              "POST /health/recheck (X-Vibe-Deck: 1)",
              "POST /plan/refresh (X-Vibe-Deck: 1)",
              "GET /deck/wait?after=<seq>",
              "POST /tool/next|prev (X-Vibe-Deck: 1)",
              "POST /tool/set?tool=<tool>[&quiet=1] (X-Vibe-Deck: 1)",
              "POST /dial/<tool_press|session_prev|session_next|session_press> (X-Vibe-Deck: 1)",
            ],
          });
          return;
      }
      if (url.pathname.startsWith("/dial/")) {
        const action = url.pathname.slice("/dial/".length);
        if (!isDialAction(action)) {
          sendJson(res, 400, { error: "bad_dial_action" });
          return;
        }
        const ev = queueDial(action);
        sendJson(res, 200, { ok: true, seq: ev.seq, action, tool: ev.tool });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      sendJson(res, 500, {
        error: "internal_error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      process.stderr.write(
        `[vibe-deck-bridge] port ${port} is already in use — another bridge (LaunchAgent com.vibe.deck.bridge?) is probably running. Exiting.\n`,
      );
    } else {
      process.stderr.write(`[vibe-deck-bridge] server error: ${err.message}\n`);
    }
    process.exit(1);
  });

  server.listen(port, "127.0.0.1");
  return server;
}
