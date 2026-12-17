import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Real implementation from the compiled adapter (npm run build first).
import {
  collectGemini,
  decideState,
  inferFromTranscriptLines,
  parseDbTime,
  queryViaCli,
  resetGeminiCaches,
  summarizeToolCall,
} from "../dist/adapters/gemini.js";

const L = (o) => JSON.stringify(o);
const planner = (extra = {}) =>
  L({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", ...extra });

test("parseDbTime handles DB timestamps and the zero value", () => {
  assert.equal(parseDbTime("2026-12-17 00:10:05.983925+00:00"), Date.parse("2026-12-17T00:10:05.983Z"));
  assert.equal(parseDbTime("0001-01-01 00:00:00+00:00"), 0);
  assert.equal(parseDbTime(""), 0);
});

test("summarizeToolCall prefers command-like args and truncates to 30 chars", () => {
  const s = summarizeToolCall("run_command", { CommandLine: '"python3 - <<PY\\nprint(1)\\nPY"', Cwd: "/x" });
  assert.ok(s.startsWith("run_command: python3"));
  assert.ok([...s].length <= 30);
  assert.equal(summarizeToolCall("update_focus", {}), "update_focus");
});

test("transcript: final answer (no tool calls) = final", () => {
  const info = inferFromTranscriptLines([
    L({ type: "USER_INPUT", status: "DONE" }),
    planner({ tool_calls: [{ name: "view_file", args: { AbsolutePath: "/a/b.txt" } }] }),
    L({ type: "GENERIC", status: "DONE", source: "MODEL" }),
    planner({ content: "終わりました" }),
  ]);
  assert.equal(info.lastKind, "final");
});

test("transcript: mid-turn planner tool call carries a detail", () => {
  const info = inferFromTranscriptLines([
    L({ type: "USER_INPUT", status: "DONE" }),
    planner({ tool_calls: [{ name: "run_command", args: { CommandLine: "git push" } }] }),
  ]);
  assert.equal(info.lastKind, "planner_tools");
  assert.equal(info.detail, "run_command: git push");
});

test("transcript: SYSTEM_MESSAGE / CHECKPOINT after the answer do not hide it", () => {
  const info = inferFromTranscriptLines([
    planner({ content: "done" }),
    L({ type: "SYSTEM_MESSAGE", status: "DONE", source: "SYSTEM" }),
    L({ type: "CHECKPOINT", status: "DONE", source: "SYSTEM" }),
  ]);
  assert.equal(info.lastKind, "final");
});

test("transcript: WAITING step = waiting (needs_input) with the planner's tool summary", () => {
  const info = inferFromTranscriptLines([
    planner({ tool_calls: [{ name: "run_command", args: { CommandLine: "rm -rf build" } }] }),
    L({ type: "GENERIC", status: "WAITING", source: "MODEL" }),
  ]);
  assert.equal(info.lastKind, "waiting");
  assert.equal(info.detail, "run_command: rm -rf build");
});

test("transcript: ERROR / ERROR_MESSAGE / CANCELED / partial line", () => {
  assert.equal(inferFromTranscriptLines([L({ type: "ERROR_MESSAGE", status: "DONE", source: "SYSTEM" })]).lastKind, "error");
  assert.equal(inferFromTranscriptLines([planner({ status: "ERROR" }).replace('"DONE"', '"ERROR"')]).lastKind, "error");
  assert.equal(inferFromTranscriptLines([L({ type: "PLANNER_RESPONSE", status: "CANCELED" })]).lastKind, "canceled");
  assert.equal(inferFromTranscriptLines(['{"type":"PLANNER_RESP', L({ type: "USER_INPUT", status: "DONE" })]).lastKind, "user");
  assert.equal(inferFromTranscriptLines([]).lastKind, "none");
});

const NOW = Date.parse("2026-12-17T01:00:00Z");
const baseRow = {
  conversation_id: "c1",
  title: "t",
  preview: "",
  step_count: 10,
  last_modified_time: "2026-12-17 00:59:50+00:00",
  workspace_uris: "",
  status: "CASCADE_RUN_STATUS_IDLE",
  not_fully_idle: 0,
  killed: 0,
  last_user_input_time: "",
  parent_conversation_id: "",
  nesting_depth: 0,
};
const decide = (over, tail, extra = {}) =>
  decideState({
    row: { ...baseRow, ...over },
    tail,
    now: NOW,
    appAlive: true,
    busyChildren: 0,
    grew: false,
    lastActivity: Date.parse("2026-12-17T00:59:50Z"),
    ...extra,
  });

test("decideState: RUNNING / not_fully_idle -> thinking; stale or app dead -> idle", () => {
  assert.equal(decide({ status: "CASCADE_RUN_STATUS_RUNNING", not_fully_idle: 1 }, { lastKind: "tool" }).state, "thinking");
  assert.equal(decide({ not_fully_idle: 1 }, { lastKind: "tool" }).state, "thinking");
  assert.equal(
    decide({ status: "CASCADE_RUN_STATUS_RUNNING" }, { lastKind: "tool" }, { appAlive: false }).state,
    "idle",
  );
  assert.equal(
    decide({ status: "CASCADE_RUN_STATUS_RUNNING" }, { lastKind: "tool" }, { lastActivity: NOW - 3600_000 }).state,
    "idle",
  );
});

test("decideState: idle DB + final answer = done (held 30 min) then idle", () => {
  assert.equal(decide({}, { lastKind: "final" }).state, "done");
  assert.equal(decide({}, { lastKind: "final" }, { lastActivity: NOW - 31 * 60_000 }).state, "idle");
});

test("decideState: error, waiting, killed, sub-agents", () => {
  assert.equal(decide({}, { lastKind: "error" }).state, "error");
  const w = decide({}, { lastKind: "waiting", detail: "run_command: x" });
  assert.equal(w.state, "needs_input");
  assert.equal(w.detail, "run_command: x");
  assert.equal(decide({ killed: 1, not_fully_idle: 1 }, { lastKind: "tool" }).state, "idle");
  const k = decide({}, { lastKind: "final" }, { busyChildren: 2 });
  assert.equal(k.state, "thinking");
  assert.equal(k.detail, "サブエージェント 2 件実行中");
});

test("decideState: DB lag — growing log without a final answer = thinking", () => {
  assert.equal(decide({}, { lastKind: "tool" }, { grew: true }).state, "thinking");
  assert.equal(decide({}, { lastKind: "tool" }, { grew: false }).state, "idle");
  assert.equal(decide({}, { lastKind: "user" }).state, "thinking");
});

// --- end-to-end against a temp DB + brain dir -------------------------------

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), "vibe-gemini-"));
  const dbPath = join(dir, "conversation_summaries.db");
  const brain = join(dir, "brain");
  mkdirSync(brain);
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT '', preview text NOT NULL DEFAULT '',
    step_count integer NOT NULL DEFAULT 0, last_modified_time datetime NOT NULL, workspace_uris text NOT NULL DEFAULT '',
    status text NOT NULL DEFAULT '', not_fully_idle numeric NOT NULL DEFAULT 0, killed numeric NOT NULL DEFAULT 0,
    last_user_input_time datetime NOT NULL DEFAULT '', parent_conversation_id text NOT NULL DEFAULT '',
    nesting_depth integer NOT NULL DEFAULT 0)`);
  const ins = db.prepare(
    `INSERT INTO conversation_summaries (conversation_id,title,preview,step_count,last_modified_time,workspace_uris,status,not_fully_idle,killed,last_user_input_time,parent_conversation_id,nesting_depth)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const ts = (secAgo) => new Date(Date.now() - secAgo * 1000).toISOString().replace("T", " ").replace("Z", "+00:00");
  const add = (id, o, lines) => {
    ins.run(id, o.title ?? "", o.preview ?? "", 5, ts(o.ago ?? 5), o.ws ?? "", o.status ?? "CASCADE_RUN_STATUS_IDLE", o.nfi ?? 0, o.killed ?? 0, "", o.parent ?? "", o.parent ? 1 : 0);
    if (lines) {
      const d = join(brain, id, ".system_generated", "logs");
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "transcript.jsonl"), lines.join("\n") + "\n");
    }
  };
  return { dir, dbPath, brain, db, add };
}

test("collectGemini: states, titles, sub-agent roll-up from a DB + transcripts", async () => {
  resetGeminiCaches();
  const fx = makeFixture();
  try {
    fx.add("run", { title: "実行中の会話", status: "CASCADE_RUN_STATUS_RUNNING", nfi: 1 }, [
      L({ type: "USER_INPUT", status: "DONE" }),
      planner({ tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }] }),
    ]);
    fx.add("fin", { title: "", preview: "プレビュー文", ago: 20 }, [planner({ content: "完了" })]);
    fx.add("err", { title: "エラー会話", ago: 30 }, [L({ type: "ERROR_MESSAGE", status: "DONE", source: "SYSTEM" })]);
    fx.add("par", { title: "親", ago: 40 }, [planner({ content: "完了" })]);
    fx.add("kid", { ago: 3, parent: "par", status: "CASCADE_RUN_STATUS_RUNNING", nfi: 1 }, null);
    fx.add("old", { title: "古い", ago: 60 * 60 * 20 }, [planner({ content: "完了" })]);
    fx.db.close();

    const r = await collectGemini({ dbPath: fx.dbPath, brainDir: fx.brain, appAlive: true });
    const by = Object.fromEntries(r.agents.map((a) => [a.id, a]));
    assert.equal(by.run.state, "thinking");
    assert.equal(by.run.title, "実行中の会話");
    assert.equal(by.run.detail, "run_command: npm test");
    assert.equal(by.fin.state, "done");
    assert.equal(by.fin.title, "プレビュー文");
    assert.equal(by.err.state, "error");
    assert.equal(by.par.state, "thinking", "running child makes the parent thinking");
    assert.equal(by.par.detail, "サブエージェント実行中");
    assert.equal(by.kid, undefined, "child conversations are not lanes");
    assert.equal(by.old, undefined, "older than the 12 h horizon is dropped");
    assert.equal(by.run.focusAction.payload, "Antigravity");
    assert.equal(r.tool, "gemini");
    assert.equal(r.health, "ok");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("collectGemini: app not running -> a leftover RUNNING flag is idle", async () => {
  resetGeminiCaches();
  const fx = makeFixture();
  try {
    fx.add("zombie", { title: "z", status: "CASCADE_RUN_STATUS_RUNNING", nfi: 1 }, [L({ type: "GENERIC", status: "DONE", source: "MODEL" })]);
    fx.db.close();
    const r = await collectGemini({ dbPath: fx.dbPath, brainDir: fx.brain, appAlive: false });
    assert.equal(r.agents[0].state, "idle");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("queryViaCli (sqlite3 -readonly fallback) reads the same rows", async () => {
  const fx = makeFixture();
  try {
    fx.add("a", { title: "cli" }, null);
    fx.db.close();
    const rows = await queryViaCli(fx.dbPath);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, "cli");
    assert.equal(typeof rows[0].not_fully_idle, "number");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("collectGemini: DB missing -> falls back to brain transcripts, degraded", async () => {
  resetGeminiCaches();
  const fx = makeFixture();
  try {
    fx.add("only", { title: "x" }, [planner({ content: "ok" })]);
    fx.db.close();
    rmSync(fx.dbPath);
    const r = await collectGemini({ dbPath: fx.dbPath, brainDir: fx.brain, appAlive: true });
    assert.equal(r.health, "degraded");
    assert.match(r.note, /transcripts only/);
    assert.equal(r.agents[0].id, "only");
    assert.equal(r.agents[0].state, "done");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
