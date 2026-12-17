import test from "node:test";
import assert from "node:assert/strict";
import { applyEvents, recordEvent, resetEvents } from "../dist/lib/events.js";

const agent = (id, state = "thinking", updatedAt = 0) => ({
  id,
  slot: 1,
  title: id,
  state,
  updatedAt,
});

test("event matches the session id exactly, never a substring", () => {
  resetEvents();
  recordEvent("claude", "needs_input", "abc");
  const agents = [agent("xxabcxx"), agent("abc"), agent("abcd")];
  applyEvents("claude", agents);
  assert.deepEqual(agents.map((a) => a.state), ["thinking", "needs_input", "thinking"]);
});

test("events with an empty session id are not recorded", () => {
  resetEvents();
  recordEvent("claude", "needs_input", "");
  const agents = [agent("anything")];
  applyEvents("claude", agents);
  assert.equal(agents[0].state, "thinking");
});

test("transcript path whose file name is the id still matches", () => {
  resetEvents();
  recordEvent("claude", "needs_input", "s1");
  const agents = [agent("/x/projects/p/s1.jsonl")];
  applyEvents("claude", agents);
  assert.equal(agents[0].state, "needs_input");
});
