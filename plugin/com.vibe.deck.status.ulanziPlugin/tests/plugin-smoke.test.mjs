// Integration smoke test: run the real plugin.js against a mock Ulanzi Studio
// (WebSocket) and a mock bridge (HTTP) with a throw-away HOME.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws");
const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.join(here, "..", "app", "plugin.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("plugin: log only on state change, 1s single pending poll with guard header, guard blocks on non-ok bridge", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-plugin-"));
  fs.mkdirSync(path.join(home, "Library/Logs"), { recursive: true });
  const logFile = path.join(home, "Library/Logs/vibe-deck-plugin.log");

  let bridgeMode = "ok"; // "ok" | "degraded"
  let agentState = "thinking";
  const pendingCalls = [];
  const bridge = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/status") {
      const now = Date.now();
      res.end(
        JSON.stringify({
          tool: "claude",
          bridge: bridgeMode,
          updatedAt: now,
          agents: [1, 2, 3, 4, 5].map((slot) => ({
            slot,
            id: `sess-${slot}`,
            title: `S${slot}`,
            state: slot === 1 ? agentState : "idle",
            updatedAt: now,
          })),
        }),
      );
      return;
    }
    if (url.pathname === "/profile/pending") {
      pendingCalls.push({ method: req.method, guard: req.headers["x-vibe-deck"], at: Date.now() });
      res.end(JSON.stringify({ pending: null, current: "" }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((r) => bridge.listen(0, "127.0.0.1", r));
  const bridgePort = bridge.address().port;

  const states = [];
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  wss.on("connection", (ws) => {
    ws.on("message", (data) => {
      const msg = JSON.parse(String(data));
      if (msg.cmd === "connected") {
        for (let i = 0; i < 5; i += 1) {
          ws.send(
            JSON.stringify({
              cmd: "add",
              uuid: "com.vibe.deck.status.agent",
              actionid: `a${i + 1}`,
              key: `${i}_0`,
              param: { slot: i + 1, tool: "claude" },
            }),
          );
        }
        ws.send(
          JSON.stringify({
            cmd: "add",
            uuid: "com.vibe.deck.status.verb",
            actionid: "v1",
            key: "0_1",
            param: { verb: "accept", tool: "claude" },
          }),
        );
        ws.sendVerb = () =>
          ws.send(
            JSON.stringify({
              cmd: "run",
              uuid: "com.vibe.deck.status.verb",
              actionid: "v1",
              param: { verb: "accept", tool: "claude" },
            }),
          );
        wss.ws = ws;
      } else if (msg.cmd === "state") {
        states.push(msg);
      }
    });
  });
  const wsPort = wss.address().port;

  const child = spawn(process.execPath, [PLUGIN, "127.0.0.1", String(wsPort)], {
    env: {
      ...process.env,
      HOME: home,
      VIBE_DECK_BRIDGE: `http://127.0.0.1:${bridgePort}`,
      VIBE_DECK_NO_SOUND: "1",
    },
    stdio: "ignore",
  });
  const lines = () =>
    fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean) : [];
  const laneStateLines = () => lines().filter((l) => l.includes("lane states claude"));

  try {
    await sleep(3500);
    assert.ok(states.length > 0, "plugin painted tiles via state messages");
    // thinking animates for 3+ seconds but is ONE logical state => one log line
    assert.equal(laneStateLines().length, 1, lines().join("\n"));
    assert.ok(!lines().some((l) => l.includes("painted cards")), "no per-frame 'painted cards' lines");

    // pending poll: POST + guard header, ~1/s, never overlapping at 150ms
    assert.ok(pendingCalls.length >= 2 && pendingCalls.length <= 5, `pending polls=${pendingCalls.length}`);
    assert.ok(pendingCalls.every((c) => c.method === "POST" && c.guard === "1"));

    // a real state change adds exactly one more line
    agentState = "needs_input";
    await sleep(1200);
    assert.equal(laneStateLines().length, 2, lines().join("\n"));

    // verb guard: bridge degraded => blocked, nothing sent
    bridgeMode = "degraded";
    await sleep(400);
    wss.ws.sendVerb();
    await sleep(1200);
    assert.ok(
      lines().some((l) => l.includes("verb: guard blocked") && l.includes("not ok")),
      lines().join("\n"),
    );
    assert.ok(!lines().some((l) => l.includes("verb: sent")));
  } finally {
    child.kill();
    wss.close();
    bridge.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
