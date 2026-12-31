import test from "node:test";
import assert from "node:assert/strict";

const plan = await import("../dist/lib/plan.js");

const H = 3600_000;
const NOW = new Date(2026, 11, 31, 12, 0).getTime(); // Thu 2026-12-31 12:00 local

const CLAUDE_TEXT = `You are currently using your subscription to power your Claude Code usage

Current session: 20% used · resets 3:30pm (Asia/Tokyo)
Current week (all models): 62% used · day 3 of 7 · resets Jan 4, 2027 at 11pm (Asia/Tokyo)
Current week (Fable): 0% used · resets Jan 4, 2027 at 11pm (Asia/Tokyo)

What's contributing to your usage?
  96%  Check which models your subagents use`;

test("plan: reset text → local time (dated, time-only rolls to tomorrow, year-less Jan)", () => {
  assert.equal(plan.parseResetText("Jan 4, 2027 at 11pm", NOW), new Date(2027, 0, 4, 23, 0).getTime());
  assert.equal(plan.parseResetText("3:30pm", NOW), new Date(2026, 11, 31, 15, 30).getTime());
  assert.equal(plan.parseResetText("9am", NOW), new Date(2027, 0, 1, 9, 0).getTime());
  assert.equal(plan.parseResetText("Jan 4 at 11pm", NOW), new Date(2027, 0, 4, 23, 0).getTime());
  assert.equal(plan.parseResetText("12am", NOW), new Date(2027, 0, 1, 0, 0).getTime());
  assert.equal(plan.parseResetText("soon", NOW), null);
});

test("plan: claude /usage text → all-models group (5h + week) and Fable group", () => {
  const g = plan.parseClaudeUsage(CLAUDE_TEXT, NOW);
  assert.equal(g.length, 2);
  assert.equal(g[0].label, "Claude");
  assert.deepEqual(g[0].windows.map((w) => [w.kind, w.remaining]), [["5h", 80], ["week", 38]]);
  assert.equal(g[0].windows[1].resetsAt, new Date(2027, 0, 4, 23, 0).getTime());
  assert.equal(g[1].label, "Fable");
  assert.equal(g[1].windows[0].remaining, 100);
  // Week-only plan (no session line) still parses.
  const weekOnly = plan.parseClaudeUsage(CLAUDE_TEXT.replace(/^Current session.*$/m, ""), NOW);
  assert.deepEqual(weekOnly[0].windows.map((w) => w.kind), ["week"]);
  assert.equal(plan.parseClaudeUsage("nothing here", NOW), null);
});

test("plan: codex rateLimits and agy usage parse", () => {
  const c = plan.parseCodexRateLimits({
    rateLimits: {
      primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1798688898 },
      secondary: { usedPercent: 2, windowDurationMins: 10080, resetsAt: 1799207131 },
    },
  });
  assert.deepEqual(c[0].windows.map((w) => [w.kind, w.remaining, w.resetsAt]), [
    ["5h", 90, 1798688898000],
    ["week", 98, 1799207131000],
  ]);
  assert.equal(plan.parseCodexRateLimits({}), null);
  const a = plan.parseAgyUsage({
    command: {
      data: {
        groups: [
          { name: "Gemini Models", buckets: [
            { window: "weekly", remaining_fraction: 0.808, reset_time: "2027-01-06T23:03:26Z" },
            { window: "5h", remaining_fraction: 0.1497, reset_time: "2026-12-31T03:47:44Z" },
          ] },
          { name: "Claude and GPT models", buckets: [{ window: "5h", remaining_fraction: 0.33 }] },
        ],
      },
    },
  });
  assert.deepEqual(a.map((g) => g.label), ["Gemini", "Claude·GPT"]);
  assert.deepEqual(a[0].windows.map((w) => [w.kind, w.remaining]), [["5h", 15], ["week", 81]]);
  assert.equal(a[1].windows[0].resetsAt, null);
  assert.equal(plan.parseAgyUsage({ command: {} }), null);
  assert.equal(plan.pickPrimary("gemini", a), 0);
  assert.equal(plan.pickPrimary("claude", a), 0);
});

test("plan: window view — aged reset, pace, over-pace (not on day 1), runs-out time", () => {
  const WEEK = 7 * 24 * H;
  // Reset already passed → full again.
  const passed = plan.windowView({ kind: "5h", remaining: 10, resetsAt: NOW - 1, windowMs: 5 * H }, NOW);
  assert.equal(passed.remaining, 100);
  assert.equal(passed.resetLabel, "回復済み");
  // 5h: countdown, no pace.
  const five = plan.windowView({ kind: "5h", remaining: 14, resetsAt: NOW + 45 * 60_000, windowMs: 5 * H }, NOW);
  assert.equal(five.resetLabel, "あと45分");
  assert.equal(five.resetShort, "45分");
  assert.equal(five.pace, null);
  // Week, 3 days in (4 days left = 57% even-pace), 38% left → over pace, runs out before reset.
  const wk = plan.windowView({ kind: "week", remaining: 38, resetsAt: NOW + 4 * 24 * H, windowMs: WEEK }, NOW);
  assert.equal(wk.pace, 57);
  assert.equal(wk.overPace, true);
  assert.ok(wk.runsOutLabel.length > 0, "runs-out time shown");
  assert.equal(wk.resetShort, "4日");
  // First day of the week: 80% left vs 98% pace is not flagged yet.
  const day1 = plan.windowView({ kind: "week", remaining: 80, resetsAt: NOW + 6.9 * 24 * H, windowMs: WEEK }, NOW);
  assert.equal(day1.overPace, false);
  assert.equal(day1.runsOutLabel, "");
});

test("plan: planView picks the binding window of the primary group; stale after 45 min", () => {
  const snap = {
    tool: "codex",
    primary: 0,
    fetchedAt: NOW - 50 * 60_000,
    groups: [{ label: "Codex", windows: [
      { kind: "5h", remaining: 90, resetsAt: NOW + H, windowMs: 5 * H },
      { kind: "week", remaining: 30, resetsAt: NOW + 2 * 24 * H, windowMs: 7 * 24 * H },
    ] }],
  };
  const [v] = plan.planView([snap], NOW);
  assert.equal(v.binding.kind, "week");
  assert.equal(v.binding.remaining, 30);
  assert.equal(v.stale, true);
});
