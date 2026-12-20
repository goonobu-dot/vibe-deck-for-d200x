import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "vd-board-"));
process.env.VIBE_DECK_STATE = join(dir, "state.json");
process.env.VIBE_DECK_SETTINGS = join(dir, "settings.json");

const board = await import("../dist/lib/board.js");
const fuel = await import("../dist/lib/fuel.js");
const health = await import("../dist/lib/health.js");
const night = await import("../dist/lib/night.js");
const settings = await import("../dist/lib/settings.js");

const NOW = 1_800_000_000_000;
const e = (tool, id, state, ago = 1000, extra = {}) => ({
  tool, id, title: id, state, updatedAt: NOW - ago, ...extra,
});

test("effectiveState: fresh done, old unread done, read done", () => {
  assert.equal(board.effectiveState("done", NOW - 1000, undefined, NOW), "done");
  assert.equal(board.effectiveState("done", NOW - 120_000, undefined, NOW), "done_old");
  assert.equal(board.effectiveState("done", NOW - 120_000, NOW - 60_000, NOW), "idle");
  assert.equal(board.effectiveState("thinking", NOW - 1, NOW, NOW), "thinking");
});

test("mixed lanes: needs-me and running work beat idle, across tools", () => {
  board.resetBoard();
  const lanes = board.assignMixedLanes([
    e("claude", "i1", "idle", 10), e("claude", "i2", "idle", 20), e("codex", "i3", "idle", 30),
    e("cursor", "i4", "idle", 40), e("gemini", "i5", "idle", 50),
    e("codex", "ask", "needs_input"), e("cursor", "run", "thinking"),
  ], NOW);
  assert.equal(lanes.length, 5);
  const ids = lanes.map((l) => l.id);
  assert.ok(ids.includes("ask") && ids.includes("run"));
  assert.equal(lanes.find((l) => l.id === "ask").tool, "codex");
});

test("mixed lanes are sticky: a state change does not slide other cards", () => {
  board.resetBoard();
  const a = [e("claude", "A", "thinking", 10), e("codex", "B", "thinking", 20), e("cursor", "C", "thinking", 30)];
  const first = board.assignMixedLanes(a, NOW).map((l) => l.id);
  a[2] = e("cursor", "C", "needs_input", 1); // C now ranks first
  const second = board.assignMixedLanes(a, NOW).map((l) => l.id);
  assert.deepEqual(second, first);
});

test("empty lanes carry no tool", () => {
  board.resetBoard();
  const lanes = board.assignMixedLanes([e("claude", "A", "thinking")], NOW);
  assert.equal(lanes.filter((l) => l.state === "empty" && l.tool === null).length, 4);
});

test("inbox order: questions, errors, then unread finishes (oldest first); ack removes", () => {
  board.resetBoard();
  const entries = [
    e("claude", "d-new", "done", 1000), e("codex", "d-old", "done", 200_000),
    e("cursor", "err", "error", 5000), e("gemini", "q", "needs_input", 3000),
    e("claude", "t", "thinking"),
  ];
  let inbox = board.buildInbox(entries, NOW);
  assert.deepEqual(inbox.items.map((i) => i.id), ["q", "err", "d-old", "d-new"]);
  assert.equal(inbox.count, 4);
  assert.equal(inbox.next.id, "q");
  board.ackSession("codex", "d-old", NOW);
  inbox = board.buildInbox(entries, NOW);
  assert.deepEqual(inbox.items.map((i) => i.id), ["q", "err", "d-new"]);
});

test("fuel: Codex rate limits + context from a token_count line", () => {
  const line = JSON.stringify({
    timestamp: "2026-12-17T07:23:29.697Z",
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { last_token_usage: { input_tokens: 129200 }, model_context_window: 258400 },
      rate_limits: { primary: { used_percent: 10.0, resets_at: 1797503889 }, secondary: { used_percent: 48.4 } },
    },
  });
  const r = fuel.parseCodexTail(`garbage\n${line}\n{"type":"x"}\n`);
  assert.equal(r.fiveHour.pct, 10);
  assert.equal(r.fiveHour.resetsAt, 1797503889000);
  assert.equal(r.week.pct, 48);
  assert.equal(r.context.pct, 50);
  assert.equal(fuel.parseCodexTail("nothing here"), null);
});

test("fuel: Claude context from the last assistant usage", () => {
  const msg = (n) => JSON.stringify({ type: "assistant", timestamp: "2026-12-20T00:00:00Z",
    message: { model: "claude-opus-5-5", usage: { input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: n } } });
  assert.equal(fuel.parseClaudeTail(`${msg(10)}\n${msg(100_000)}\n`).context.pct, 50);
  assert.equal(fuel.claudeContextWindow("claude-opus-5-5[1m]", 10), 1_000_000);
  assert.equal(fuel.claudeContextWindow("claude-opus-5-5", 300_000), 1_000_000);
});

test("health: launchctl parsing and evaluation", () => {
  const t = health.parseLaunchctlList("PID\tStatus\tLabel\n123\t0\tcom.a\n-\t1\tcom.b\n-\t0\tcom.c\n");
  assert.deepEqual(t.get("com.a"), { pid: 123, status: 0 });
  assert.equal(health.evalLaunchd({ name: "A", type: "launchd", label: "com.a" }, t).ok, true);
  assert.equal(health.evalLaunchd({ name: "B", type: "launchd", label: "com.b" }, t).ok, false);
  assert.equal(health.evalLaunchd({ name: "C", type: "launchd", label: "com.c", expect: "exit0" }, t).ok, true);
  assert.equal(health.evalLaunchd({ name: "D", type: "launchd", label: "com.zz" }, t).reason, "not loaded");
});

test("health: dated-log and file-age checks", async () => {
  const log = join(dir, "log.md");
  writeFileSync(log, "- 2026-12-01 | a\n- 2026-12-14 | b\n");
  const f = join(dir, "stamp");
  writeFileSync(f, "x");
  const now = Date.parse("2026-12-20T12:00:00");
  utimesSync(f, new Date(now - 3 * 3600_000), new Date(now - 3 * 3600_000));
  const r = await health.runHealth([
    { name: "W", type: "dated-log", path: log, maxAgeDays: 14 },
    { name: "W2", type: "dated-log", path: log, maxAgeDays: 3 },
    { name: "F", type: "file-age", path: f, maxAgeHours: 26 },
    { name: "M", type: "file-age", path: join(dir, "nope"), maxAgeHours: 1 },
  ], now);
  assert.deepEqual(r.results.map((x) => x.ok), [true, false, true, false]);
  assert.equal(r.failing.length, 2);
  assert.equal(r.results[3].reason, "missing");
});

test("night: window wraps midnight; manual and quiet override", () => {
  const at = (h, m = 0) => new Date(2026, 11, 20, h, m);
  assert.equal(night.inWindow(at(23, 30), "23:00", "07:00"), true);
  assert.equal(night.inWindow(at(6, 59), "23:00", "07:00"), true);
  assert.equal(night.inWindow(at(12), "23:00", "07:00"), false);
  assert.equal(night.inWindow(at(12), undefined, undefined), false);
  const no = () => false;
  const yes = () => true;
  assert.equal(night.evaluateNight(at(12), {}, "on", no).night, true);
  assert.equal(night.evaluateNight(at(23, 30), { start: "23:00", end: "07:00" }, "off", yes).night, false);
  assert.equal(night.evaluateNight(at(12), { followQuiet: true }, "auto", yes).reason, "quiet");
  assert.equal(night.evaluateNight(at(12), { followQuiet: false }, "auto", yes).night, false);
  // Default: quiet.py alone does not turn the deck dark (it also runs all day).
  assert.equal(night.evaluateNight(at(12), {}, "auto", yes).night, false);
  assert.equal(settings.parseSettings(null).night.followQuiet, false);
});

test("settings: defaults, validation, bad entries dropped", () => {
  const d = settings.parseSettings(null);
  assert.equal(d.health.length, settings.DEFAULT_HEALTH.length);
  const s = settings.parseSettings({
    night: { start: "22:00", end: "6:30", followQuiet: false },
    health: [
      { name: "ok", type: "launchd", label: "com.x" },
      { name: "bad label", type: "launchd", label: "com.x; rm -rf /" },
      { name: "", type: "file-age", path: "/x", maxAgeHours: 1 },
      { name: "cmd", type: "command", run: "curl evil" },
    ],
  });
  assert.equal(s.night.start, "22:00");
  assert.equal(s.night.followQuiet, false);
  assert.deepEqual(s.health.map((h) => h.name), ["ok"]);
  assert.equal(settings.parseSettings({ night: { start: "25:00", end: "07:00" } }).night.start, undefined);
});

test("fuel aging: reset windows read 0 and flagged; old context dropped", () => {
  const now = 2_000_000_000_000;
  const r = fuel.ageFuel({
    updatedAt: now,
    codex: { at: now - 3 * 86400_000, fiveHour: { pct: 70, resetsAt: now - 1 }, week: { pct: 48, resetsAt: now + 1 }, context: { pct: 40 } },
    claude: { at: now - 10 * 60_000, context: { pct: 24 } },
  }, now);
  assert.deepEqual(r.codex.fiveHour, { pct: 0, reset: true });
  assert.equal(r.codex.week.pct, 48);
  assert.equal(r.codex.context, undefined);
  assert.equal(r.claude.context.pct, 24);
});
