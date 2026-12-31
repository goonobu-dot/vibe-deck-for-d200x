// Integration smoke test: run the real plugin.js against a mock Ulanzi Studio
// (WebSocket) and a mock bridge (HTTP) with a throw-away HOME.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws");
const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.join(here, "..", "app", "plugin.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("plugin: mixed board, log only on state change, quiet lane select, night mode, instant tool switch, guard blocks on non-ok bridge", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-plugin-"));
  fs.mkdirSync(path.join(home, "Library/Logs"), { recursive: true });
  const logFile = path.join(home, "Library/Logs/vibe-deck-plugin.log");

  let bridgeMode = "ok"; // "ok" | "degraded"
  let agentState = "thinking";
  const statusTools = [];
  const posts = [];
  let night = false;
  const LANE_TOOLS = ["claude", "codex", "cursor", "gemini", null];
  let deck = { tool: "claude", seq: 1, events: [] };
  const deckWaiters = [];
  const pushTool = (tool) => {
    deck.seq += 1;
    deck.tool = tool;
    deck.events.push({ seq: deck.seq, type: "tool", tool });
    for (const w of deckWaiters.splice(0)) w();
  };
  const bridge = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/status") {
      statusTools.push(url.searchParams.get("tool"));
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
    if (url.pathname === "/board") {
      const now = Date.now();
      res.end(
        JSON.stringify({
          tool: deck.tool,
          lanes: LANE_TOOLS.map((tool, i) => ({
            slot: i + 1,
            tool,
            id: tool ? `sess-${i + 1}` : `ready-${i + 1}`,
            title: tool ? `S${i + 1}` : "",
            state: !tool ? "empty" : i === 0 ? agentState : "idle",
            updatedAt: now,
          })),
          inbox: {
            count: agentState === "needs_input" ? 1 : 0,
            needsInput: agentState === "needs_input" ? 1 : 0,
            error: 0,
            done: 0,
            next: agentState === "needs_input" ? { tool: "claude", id: "sess-1", title: "S1", state: "needs_input" } : null,
          },
          fuel: { codex: { at: now, fiveHour: { pct: 40 } } },
          plan: {
            tools: [
              { tool: "codex", primary: 0, stale: false, binding: { kind: "5h", remaining: 60, resetShort: "41分" },
                groups: [{ label: "Codex", windows: [
                  { kind: "5h", remaining: 60, pace: null, overPace: false, resetLabel: "あと41分", resetShort: "41分", runsOutLabel: "" },
                  { kind: "week", remaining: 90, pace: 80, overPace: false, resetLabel: "1/6(水) 12時", resetShort: "6日", runsOutLabel: "" },
                ] }] },
            ],
            errors: {},
          },
          health: { ok: true, total: 2, failing: [] },
          night: { night, reason: night ? "manual" : "day" },
          updatedAt: now,
        }),
      );
      return;
    }
    if (req.method === "POST") posts.push(url.pathname + url.search);
    if (url.pathname === "/ack" || url.pathname === "/tool/set") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/deck") {
      res.end(JSON.stringify({ tool: deck.tool, seq: deck.seq }));
      return;
    }
    if (url.pathname === "/deck/wait") {
      const after = Number(url.searchParams.get("after"));
      const reply = () =>
        res.end(
          JSON.stringify({
            tool: deck.tool,
            seq: deck.seq,
            events: deck.events.filter((e) => e.seq > after),
          }),
        );
      if (deck.seq > after) reply();
      else {
        const t = setTimeout(reply, 3000);
        deckWaiters.push(() => {
          clearTimeout(t);
          reply();
        });
      }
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
            key: "1_1",
            param: { verb: "accept", tool: "claude" },
          }),
        );
        ws.send(
          JSON.stringify({
            cmd: "add",
            uuid: "com.vibe.deck.status.verb",
            actionid: "w1",
            key: "0_1",
            param: { widget: "inbox", icon: "inbox", name: "Inbox" },
          }),
        );
        ws.send(
          JSON.stringify({
            cmd: "add",
            uuid: "com.vibe.deck.status.verb",
            actionid: "w2",
            key: "1_2",
            param: { widget: "fuel", icon: "fuel", name: "Fuel" },
          }),
        );
        ws.send(
          JSON.stringify({
            cmd: "add",
            uuid: "com.vibe.deck.status.verb",
            actionid: "w3",
            key: "3_1",
            param: { widget: "plan-codex", icon: "fuel", name: "Codex" },
          }),
        );
        ws.pressFuel = () =>
          ws.send(
            JSON.stringify({
              cmd: "run",
              uuid: "com.vibe.deck.status.verb",
              actionid: "w2",
              param: { widget: "fuel", icon: "fuel", name: "Fuel" },
            }),
          );
        ws.pressLane = (n) =>
          ws.send(
            JSON.stringify({
              cmd: "run",
              uuid: "com.vibe.deck.status.agent",
              actionid: `a${n}`,
              param: { slot: n },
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
      VIBE_DECK_NO_FOCUS: "1",
      // HOME is a temp dir: keep the real per-user site-packages (Pillow).
      PYTHONUSERBASE: execFileSync("python3", ["-m", "site", "--user-base"]).toString().trim(),
    },
    stdio: "ignore",
  });
  const lines = () =>
    fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean) : [];
  const laneStateLines = () => lines().filter((l) => l.includes("lane states"));
  const painted = (id, pred = () => true) =>
    states.some((m) => (m.param?.statelist || []).some((i) => i.actionid === id && pred(i)));

  try {
    await sleep(3500);
    assert.ok(states.length > 0, "plugin painted tiles via state messages");
    // thinking animates for 3+ seconds but is ONE logical state => one log line
    assert.equal(laneStateLines().length, 1, lines().join("\n"));
    assert.ok(!lines().some((l) => l.includes("painted cards")), "no per-frame 'painted cards' lines");

    // the verb key got the ACTIVE tool's themed icon (type 1 image)
    assert.ok(
      states.some((m) => (m.param?.statelist || []).some((i) => i.actionid === "v1" && i.type === 1)),
      "verb key painted with a theme icon",
    );

    // lanes show every tool: the log names each lane's tool
    assert.ok(laneStateLines()[0].includes("2:codex/idle"), laneStateLines()[0]);
    // live gauge painted by the renderer (type 1 PNG)
    assert.ok(painted("w1", (i) => i.type === 1 && i.data.length > 500), "inbox gauge painted\n" + lines().join("\n"));
    assert.ok(painted("w2", (i) => i.type === 1 && i.data.length > 500), "plan gauge painted");
    assert.ok(lines().some((l) => l.includes("widget fuel") && l.includes("Codex 5時間 60%")), lines().join("\n"));
    assert.ok(painted("w3", (i) => i.type === 1 && i.data.length > 500), "per-AI plan key painted");
    assert.ok(lines().some((l) => l.includes("widget plan-codex") && l.includes("5h:60 week:90")), lines().join("\n"));
    // Press: asks the bridge for fresh numbers (once per 30 s).
    wss.ws.pressFuel();
    await sleep(300);
    wss.ws.pressFuel();
    await sleep(300);
    assert.equal(posts.filter((p) => p === "/plan/refresh").length, 1, posts.join(" "));
    assert.ok(lines().some((l) => l.includes("plan press: refreshed recently")), lines().join("\n"));

    // tool switch arrives by long-poll and re-targets the control keys at once
    const t0 = Date.now();
    pushTool("codex");
    await sleep(1600);
    const sw = lines().find((l) => l.includes("tool switch claude -> codex"));
    assert.ok(sw, lines().join("\n"));
    assert.ok(Date.parse(sw.slice(1, 25)) - t0 < 500, "switch landed within 500ms");
    assert.ok(!statusTools.length, "lanes come from /board, not per-tool /status");
    pushTool("claude");
    await sleep(1200);

    // pressing a lane selects that session: ack + quiet tool switch
    wss.ws.pressLane(3); // cursor lane
    await sleep(600);
    assert.ok(posts.some((p) => p.startsWith("/ack?tool=cursor&id=sess-3")), posts.join(" "));
    assert.ok(posts.includes("/tool/set?tool=cursor&quiet=1"), posts.join(" "));
    assert.ok(lines().some((l) => l.includes("tool switch claude -> cursor") && l.includes("(quiet)")));
    deck.tool = "cursor";
    pushTool("claude");
    await sleep(800);

    // night: control keys go dark (black PNG), then come back
    const before = states.length;
    night = true;
    await sleep(800);
    assert.ok(lines().some((l) => l.includes("night on")), lines().join("\n"));
    const darkV1 = states
      .slice(before)
      .some((m) => (m.param?.statelist || []).some((i) => i.actionid === "v1" && i.data && i.data.length < 200));
    assert.ok(darkV1, "accept key switched off at night");
    // touch-to-wake: a press on a dark key only wakes the deck (no verb fires)
    const verbLinesBefore = lines().filter((l) => l.includes("verb:")).length;
    wss.ws.sendVerb();
    await sleep(500);
    assert.ok(lines().some((l) => l.includes("night: woken by key") && l.includes("wake only")), lines().join("\n"));
    assert.ok(lines().some((l) => l.includes("night off")), "deck lit after the wake press");
    assert.equal(lines().filter((l) => l.includes("verb:")).length, verbLinesBefore, "dark key fired nothing");
    night = false;
    await sleep(800);
    assert.ok(lines().some((l) => l.includes("night off")));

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
