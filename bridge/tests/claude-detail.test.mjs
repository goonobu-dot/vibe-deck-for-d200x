import test from "node:test";
import assert from "node:assert/strict";

// Real implementation from the compiled adapter (npm run build first).
import {
  inferFromLines,
  summarizeToolUse,
} from "../dist/adapters/claude.js";

const line = (obj) => JSON.stringify(obj);

function assistantLine({ content, stop = null }) {
  return line({
    type: "assistant",
    message: {
      ...(stop ? { stop_reason: stop } : {}),
      content,
    },
  });
}

test("needs_input attaches detail from the trailing AskUserQuestion", () => {
  const parsed = inferFromLines(
    [
      assistantLine({
        content: [
          {
            type: "tool_use",
            name: "AskUserQuestion",
            input: { questions: [{ question: "デプロイしますか?" }] },
          },
        ],
      }),
    ],
    "fallback",
  );
  assert.equal(parsed.state, "needs_input");
  assert.equal(parsed.detail, "AskUserQuestion: デプロイしますか?");
});

test("needs_input via Permission tool summarizes the command input", () => {
  const parsed = inferFromLines(
    [
      assistantLine({
        content: [
          {
            type: "tool_use",
            name: "PermissionRequest",
            input: { command: "git push" },
          },
        ],
      }),
    ],
    "fallback",
  );
  assert.equal(parsed.state, "needs_input");
  assert.equal(parsed.detail, "PermissionRequest: git push");
});

test("detail is capped at 30 chars with an ellipsis", () => {
  const parsed = inferFromLines(
    [
      assistantLine({
        content: [
          {
            type: "tool_use",
            name: "AskUserQuestion",
            input: { command: "x".repeat(100) },
          },
        ],
      }),
    ],
    "fallback",
  );
  assert.equal(parsed.state, "needs_input");
  assert.equal([...parsed.detail].length, 30);
  assert.ok(parsed.detail.endsWith("…"));
});

test("thinking keeps the pending tool_use detail (hook may flip it to needs_input)", () => {
  const thinking = inferFromLines(
    [
      assistantLine({
        stop: "tool_use",
        content: [
          { type: "tool_use", name: "Bash", input: { command: "ls" } },
        ],
      }),
    ],
    "fallback",
  );
  assert.equal(thinking.state, "thinking");
  assert.equal(thinking.detail, "Bash: ls");

  const done = inferFromLines(
    [
      assistantLine({
        stop: "end_turn",
        content: [{ type: "text", text: "finished" }],
      }),
    ],
    "fallback",
  );
  assert.equal(done.state, "done");
  assert.equal(done.detail, undefined);
});

test("a later tool-less assistant line clears the remembered tool_use", () => {
  const parsed = inferFromLines(
    [
      assistantLine({
        content: [
          { type: "tool_use", name: "Bash", input: { command: "rm -rf x" } },
        ],
      }),
      // Same turn ends with a question but no tool_use → no stale detail.
      assistantLine({
        content: [{ type: "tool_use", name: "AskUserQuestion", input: {} }],
      }),
    ],
    "fallback",
  );
  assert.equal(parsed.state, "needs_input");
  // detail comes from the LAST assistant tool_use, not the earlier Bash one
  assert.equal(parsed.detail, "AskUserQuestion");
});

test("summarizeToolUse survives hostile inputs", () => {
  assert.equal(summarizeToolUse("Bash", null), "Bash");
  assert.equal(summarizeToolUse("Bash", "not an object"), "Bash");
  assert.equal(summarizeToolUse("Bash", { command: "  " }), "Bash");
  assert.equal(
    summarizeToolUse("Bash", { command: "echo\n  hi\t there" }),
    "Bash: echo hi there",
  );
  // surrogate pairs (emoji) are never split by the cap
  const emoji = summarizeToolUse("T", { command: "😀".repeat(50) });
  assert.equal([...emoji].length, 30);
  assert.doesNotThrow(() => encodeURIComponent(emoji));
});

test("subagent liveness: growth holds 75s, a re-touch alone never counts", async () => {
  const { countLiveSubagents, resetGrowthTracking } = await import(
    "../dist/adapters/claude.js"
  );
  resetGrowthTracking();
  const t0 = 10_000_000;
  const snap = (a, b, mtime) => [
    { file: "/p/sess.jsonl", mtime, size: 100 },
    { file: "/p/sess/subagents/agent-a.jsonl", mtime, size: a },
    { file: "/p/sess/subagents/agent-b.jsonl", mtime, size: b },
  ];
  // first sighting with an old mtime proves nothing
  assert.equal(countLiveSubagents(snap(10, 10, t0 - 60_000), t0), 0);
  // only agent-a grew; agent-b was merely re-touched (same size, fresh mtime)
  assert.equal(countLiveSubagents(snap(20, 10, t0 + 1000), t0 + 1000), 1);
  // silent for 60s: still alive (the old rule flapped here)
  assert.equal(countLiveSubagents(snap(20, 10, t0 + 61_000), t0 + 61_000), 1);
  // 75s after the last growth: finished
  assert.equal(countLiveSubagents(snap(20, 10, t0 + 77_000), t0 + 77_000), 0);
  resetGrowthTracking();
});

test("first sighting counts as alive only when mtime is within 10s", async () => {
  const { GrowthTracker } = await import("../dist/adapters/claude.js");
  const g = new GrowthTracker();
  const now = 5_000_000;
  assert.equal(g.observe("fresh", 10, now - 3000, now).live, true);
  assert.equal(g.observe("old", 10, now - 30_000, now).live, false);
});

test("no flapping: 40 polls 0.25s apart around a few seconds of silence", async () => {
  const { GrowthTracker } = await import("../dist/adapters/claude.js");
  const g = new GrowthTracker();
  const t0 = 9_000_000;
  let size = 100;
  g.observe("a", size, t0 - 20_000, t0); // known file, old
  const seq = [];
  for (let i = 0; i < 40; i += 1) {
    const now = t0 + i * 250;
    // grows at i=2, then silent for 8s (i=2..34) and grows again at i=35
    if (i === 2 || i === 35) size += 50;
    seq.push(g.observe("a", size, now, now).live);
  }
  assert.deepEqual(seq.slice(2), new Array(38).fill(true));
});

test("tracker sweep drops files that left the scan", async () => {
  const { GrowthTracker } = await import("../dist/adapters/claude.js");
  const g = new GrowthTracker();
  for (const f of ["a", "b", "c"]) g.observe(f, 1, 0, 0);
  g.sweep(new Set(["b"]));
  assert.equal(g.size, 1);
});

test("activity time follows growth; a re-touched mtime is ignored", async () => {
  const { sessionActivityAt, resetGrowthTracking } = await import(
    "../dist/adapters/claude.js"
  );
  resetGrowthTracking();
  const t0 = 20_000_000;
  const files = (size, mtime) => [{ file: "/p/s.jsonl", mtime, size }];
  // first sighting: activity = mtime
  assert.equal(sessionActivityAt(files(100, t0 - 600_000), t0), t0 - 600_000);
  // finished record touched again with no growth: activity stays old
  assert.equal(sessionActivityAt(files(100, t0 + 5000), t0 + 5000), t0 - 600_000);
  // growth: activity = the write time (mtime), not the later poll time
  assert.equal(sessionActivityAt(files(150, t0 + 8000), t0 + 11_000), t0 + 8000);
  resetGrowthTracking();
});

test("state is read from the parent transcript, not the hottest subagent", async () => {
  const { pickParentFile } = await import("../dist/adapters/claude.js");
  const files = [
    { file: "/p/sess/subagents/agent-x.jsonl", mtime: 999, size: 1 },
    { file: "/p/sess.jsonl", mtime: 1, size: 1 },
  ];
  assert.equal(pickParentFile("sess", files).file, "/p/sess.jsonl");
  // no parent in the window: newest non-subagent, else newest of all
  const only = [{ file: "/p/sess/subagents/agent-x.jsonl", mtime: 5, size: 1 }];
  assert.equal(pickParentFile("sess", only).file, only[0].file);
});

test("pending tool_use keeps thinking up to 30 min; plain thinking idles at 5", async () => {
  const { ageState } = await import("../dist/adapters/claude.js");
  assert.equal(ageState("thinking", 400, false), "idle");
  assert.equal(ageState("thinking", 400, true), "thinking");
  assert.equal(ageState("thinking", 60 * 29, true), "thinking");
  assert.equal(ageState("thinking", 60 * 31, true), "idle");
  assert.equal(ageState("done", 100, false), "done");
});

test("pending flag: set by a trailing tool_use, cleared by its result", () => {
  const useLine = assistantLine({
    stop: "tool_use",
    content: [{ type: "tool_use", name: "Bash", input: { command: "make" } }],
  });
  const resultLine = line({ type: "user", toolUseResult: {}, message: {} });
  assert.equal(inferFromLines([useLine], "t").pending, true);
  assert.equal(inferFromLines([useLine, resultLine], "t").pending, undefined);
  const text = assistantLine({ stop: "end_turn", content: [{ type: "text", text: "ok" }] });
  assert.equal(inferFromLines([useLine, resultLine, text], "t").pending, undefined);
});
