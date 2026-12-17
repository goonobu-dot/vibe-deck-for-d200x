import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

process.env.VIBE_DECK_DEMO = "1"; // no real collectors in HTTP tests

const { startServer, finalizeAgents, isAllowedHost } = await import(
  "../dist/lib/server.js"
);
const { recordEvent, resetEvents } = await import("../dist/lib/events.js");
const { resetStickySlots } = await import("../dist/lib/slots.js");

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
    "/profile/pending?consume=1",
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
    "/profile/pending?consume=1",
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

test("POST /profile/pending?consume=1 with header is 200; plain GET peeks", async () => {
  assert.equal((await call("POST", "/profile/pending?consume=1", G)).status, 200);
  assert.equal((await call("GET", "/profile/pending")).status, 200);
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
