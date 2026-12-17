import test from "node:test";
import assert from "node:assert/strict";
import { classifyLines, inferState } from "../dist/adapters/cursor.js";

const j = (o) => JSON.stringify(o);
const turnEnded = j({ type: "turn_ended", status: "success" });
const user = j({ role: "user", message: { content: [{ type: "text", text: "hi" }] } });
const assistant = (text) =>
  j({ role: "assistant", message: { content: [{ type: "text", text }] } });

test("prose containing needs_input / error / turn_ended words does not decide state", () => {
  const prose = assistant('the field "needs_input" and an error: turn_ended waiting_for_user');
  assert.equal(classifyLines([user, prose]), "turn_open");
  assert.equal(inferState([user, prose], 5), "thinking");
});

test("turn_ended success -> done (held 30 min), then idle", () => {
  const lines = [user, assistant("done"), turnEnded];
  assert.equal(inferState(lines, 20 * 60), "done");
  assert.equal(inferState(lines, 31 * 60), "idle");
});

test("turn_ended error -> error; aborted -> done", () => {
  assert.equal(inferState([user, j({ type: "turn_ended", status: "error", error: "x" })], 5), "error");
  assert.equal(inferState([user, j({ type: "turn_ended", status: "aborted", error: "y" })], 5), "done");
});

test("assistant as last line without turn_ended stays thinking past 15 s", () => {
  assert.equal(inferState([user, assistant("working…")], 120), "thinking");
});

test("user as last line goes idle after 30 min, not blue forever", () => {
  assert.equal(inferState([user], 10 * 60), "thinking");
  assert.equal(inferState([user], 31 * 60), "idle");
});

test("explicit needs_input marker is a field, not a substring", () => {
  assert.equal(inferState([user, j({ type: "needs_input" })], 5), "needs_input");
  assert.equal(inferState([user, j({ status: "awaiting_approval" })], 5), "needs_input");
});

test("a partially written last line falls back to the previous complete line", () => {
  assert.equal(classifyLines([user, turnEnded, '{"role":"user","mess']), "done");
  assert.equal(classifyLines([]), "empty");
});
