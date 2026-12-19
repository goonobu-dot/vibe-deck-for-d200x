import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

process.env.VIBE_DECK_DEMO = "1"; // no real collectors in HTTP tests
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.VIBE_DECK_STATE = join(mkdtempSync(join(tmpdir(), "vd-")), "state.json");

const { startServer, finalizeAgents, isAllowedHost } = await import(
  "../dist/lib/server.js"
);
const { recordEvent, resetEvents } = await import("../dist/lib/events.js");
const { resetStickySlots } = await import("../dist/lib/slots.js");
const { resetDeck } = await import("../dist/lib/deck.js");

let server;
let port;

before(async () => {
  server = startServer(0);
  await new Promise((r) => server.once("listening", r));
  port = server.address().port;
});
after(() => server.close());

function call(method, path, headers = {}, host) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: { Host: host ?? `127.0.0.1:${port}`, ...headers },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}
const G = { "X-Vibe-Deck": "1" };

test("GET /health and /status work and carry no CORS header", async () => {
  const h = await call("GET", "/health");
  assert.equal(h.status, 200);
  assert.equal(h.headers["access-control-allow-origin"], undefined);
  const s = await call("GET", "/status?tool=claude");
  assert.equal(s.status, 200);
  assert.equal(s.headers["access-control-allow-origin"], undefined);
});

test("Host header other than 127.0.0.1:<port> / localhost:<port> is 403", async () => {
  assert.equal((await call("GET", "/health", {}, "evil.example")).status, 403);
  assert.equal((await call("GET", "/health", {}, `evil.example:${port}`)).status, 403);
  assert.equal((await call("GET", "/health", {}, "127.0.0.1")).status, 403); // wrong port
  assert.equal((await call("GET", "/health", {}, `localhost:${port}`)).status, 200);
});

test("isAllowedHost unit", () => {
  assert.equal(isAllowedHost("127.0.0.1:17823", 17823), true);
  assert.equal(isAllowedHost("LOCALHOST:17823", 17823), true);
  assert.equal(isAllowedHost(undefined, 17823), false);
  assert.equal(isAllowedHost("127.0.0.1:17824", 17823), false);
});

test("state-changing endpoints reject GET with 405", async () => {
  for (const p of [
    "/event?tool=claude&state=done&session=abc",
    "/invalidate?tool=claude",
    "/profile/next",
    "/profile/prev",
    "/tool/next",
    "/tool/prev",
    "/tool/set?tool=codex",
    "/dial/session_next",
  ]) {
    const r = await call("GET", p, G);
    assert.equal(r.status, 405, p);
  }
});

test("state-changing endpoints reject POST without X-Vibe-Deck: 1 with 403", async () => {
  for (const p of [
    "/event?tool=claude&state=done&session=abc",
    "/invalidate?tool=claude",
    "/profile/next",
    "/profile/prev",
    "/tool/next",
    "/tool/prev",
    "/tool/set?tool=codex",
    "/dial/session_next",
  ]) {
    assert.equal((await call("POST", p)).status, 403, p);
    assert.equal((await call("POST", p, { "X-Vibe-Deck": "0" })).status, 403, p);
  }
});

test("POST /event with the header: 200; bad state / bad session: 400", async () => {
  resetEvents();
  assert.equal(
    (await call("POST", "/event?tool=claude&state=needs_input&session=" + "a1b2c3d4-0000-4000-8000-123456789abc", G)).status,
    200,
  );
  assert.equal((await call("POST", "/event?tool=claude&state=bogus&session=abc", G)).status, 400);
  assert.equal((await call("POST", "/event?tool=claude&state=done&session=..%2Fetc", G)).status, 400);
  assert.equal((await call("POST", "/event?tool=claude&state=done&session=a%20b", G)).status, 400);
  assert.equal((await call("POST", "/event?tool=claude&state=done", G)).status, 400);
  resetEvents();
});

test("tool ring: next/prev/set cycle claude→codex→cursor→gemini and emit events", async () => {
  resetDeck("claude");
  const j = async (m, p) => JSON.parse((await call(m, p, G)).body);
  assert.equal((await j("GET", "/deck")).tool, "claude");
  assert.equal((await j("POST", "/tool/next")).tool, "codex");
  assert.equal((await j("POST", "/tool/next")).tool, "cursor");
  assert.equal((await j("POST", "/profile/next")).tool, "gemini"); // legacy alias
  assert.equal((await j("POST", "/tool/next")).tool, "claude"); // wraps
  assert.equal((await j("POST", "/tool/prev")).tool, "gemini");
  assert.equal((await j("POST", "/tool/set?tool=cursor")).tool, "cursor");
  assert.equal((await call("POST", "/tool/set?tool=vim", G)).status, 400);
  const w = await j("GET", "/deck/wait?after=0&timeout=10");
  assert.equal(w.tool, "cursor");
  assert.deepEqual(
    w.events.map((e) => e.tool),
    ["codex", "cursor", "gemini", "claude", "gemini", "cursor"],
  );
});

test("dial actions are allowlisted and queued for the active tool", async () => {
  resetDeck("codex");
  const r = await call("POST", "/dial/session_next", G);
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.body).tool, "codex");
  assert.equal((await call("POST", "/dial/rm_rf", G)).status, 400);
  const w = JSON.parse((await call("GET", "/deck/wait?after=0&timeout=10")).body);
  assert.deepEqual(w.events.map((e) => [e.type, e.action]), [["dial", "session_next"]]);
});

test("/deck/wait blocks until an event arrives, then returns it", async () => {
  resetDeck("claude");
  const t0 = Date.now();
  const pending = call("GET", "/deck/wait?after=0&timeout=5000");
  await new Promise((r) => setTimeout(r, 120));
  await call("POST", "/tool/next", G);
  const w = JSON.parse((await pending).body);
  assert.equal(w.tool, "codex");
  assert.ok(Date.now() - t0 < 2000, "woke on the event, not the timeout");
  // stale cursor (bridge restarted under the plugin) returns at once, no events
  const stale = JSON.parse((await call("GET", "/deck/wait?after=999&timeout=5000")).body);
  assert.deepEqual(stale.events, []);
  assert.equal(stale.seq, 1);
});

test("POST on a read-only endpoint is 405; unknown path 404; OPTIONS 405", async () => {
  assert.equal((await call("POST", "/status?tool=claude", G)).status, 405);
  assert.equal((await call("GET", "/nope")).status, 404);
  assert.equal((await call("OPTIONS", "/event", G)).status, 405);
});

test("applyEvents runs BEFORE assignSlots: hook-orange session lands on a visible lane", () => {
  resetEvents();
  resetStickySlots();
  const now = Date.now();
  const raw = [];
  for (let i = 1; i <= 7; i += 1) {
    raw.push({ id: `busy-${i}`, title: `busy ${i}`, state: "thinking", updatedAt: now - i });
  }
  // Oldest and lowest priority on its own — would be parked on slot 8.
  raw.push({ id: "target", title: "target", state: "idle", updatedAt: now - 60_000 });
  recordEvent("claude", "needs_input", "target");
  const out = finalizeAgents("claude", raw);
  const t = out.find((a) => a.id === "target");
  assert.ok(t, "target present");
  assert.equal(t.state, "needs_input");
  assert.ok(t.slot >= 1 && t.slot <= 5, `visible slot expected, got ${t.slot}`);
  resetEvents();
  resetStickySlots();
});

test("GET /board: five mixed lanes, inbox, night; demo data spans tools", async () => {
  const b = JSON.parse((await call("GET", "/board")).body);
  assert.equal(b.lanes.length, 5);
  assert.ok(b.inbox && typeof b.inbox.count === "number");
  assert.equal(typeof b.night.night, "boolean");
  assert.ok(["claude", "codex", "cursor", "gemini"].includes(b.tool));
});

test("POST /ack: guard header, validation, unknown session 404, known session 200", async () => {
  assert.equal((await call("POST", "/ack?tool=claude&id=x")).status, 403);
  assert.equal((await call("POST", "/ack?tool=nope&id=x", G)).status, 400);
  assert.equal((await call("POST", "/ack?tool=claude&id=", G)).status, 400);
  assert.equal((await call("POST", "/ack?tool=claude&id=never-seen", G)).status, 404);
  const b = JSON.parse((await call("GET", "/board")).body);
  const lane = b.lanes.find((l) => l.tool);
  const r = await call("POST", `/ack?tool=${lane.tool}&id=${encodeURIComponent(lane.id)}`, G);
  assert.equal(r.status, 200);
});

test("POST /night: on/off/auto; bad mode 400", async () => {
  assert.equal(JSON.parse((await call("POST", "/night?mode=on", G)).body).night, true);
  assert.equal(JSON.parse((await call("POST", "/night?mode=off", G)).body).night, false);
  assert.equal((await call("POST", "/night?mode=dark", G)).status, 400);
  await call("POST", "/night?mode=auto", G);
});

test("POST /tool/set?quiet=1 emits a quiet tool event", async () => {
  resetDeck("claude");
  await call("POST", "/tool/set?tool=codex&quiet=1", G);
  const w = JSON.parse((await call("GET", "/deck/wait?after=0&timeout=10")).body);
  assert.equal(w.events.at(-1).quiet, true);
  assert.equal(w.tool, "codex");
});
