/**
 * Unit tests for app/verbs.js — translation table + state guards + script builders.
 * Run: node --test tests/  (from the plugin directory)
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const verbs = require("../app/verbs.js");

const ALL_TOOLS = ["claude", "codex", "cursor", "gemini"];
// Antigravity has no shortcut for these (see verbs.js) — deliberately null.
const GEMINI_UNSUPPORTED = [
  "diff",
  "mode",
  "autonomy_fast",
  "autonomy_deep",
  "cycle_effort",
];
const isUnsupported = (verb, tool) =>
  tool === "gemini" && GEMINI_UNSUPPORTED.includes(verb);
const ALL_VERBS = [
  "accept",
  "reject",
  "stop",
  "diff",
  "new",
  "voice",
  "terminal",
  "mode",
  "autonomy_fast",
  "autonomy_deep",
  "cycle_model",
  "cycle_effort",
  "tool_press",
  "session_prev",
  "session_next",
  "session_press",
];

// ---------------------------------------------------------------------------
// Translation table — full verb × tool matrix
// ---------------------------------------------------------------------------

describe("translation table coverage", () => {
  test("exports exactly the planned verbs", () => {
    assert.deepEqual([...verbs.VERBS].sort(), [...ALL_VERBS].sort());
  });

  test("every verb defines every tool (or is declared unsupported)", () => {
    for (const verb of ALL_VERBS) {
      for (const tool of ALL_TOOLS) {
        const spec = verbs.getVerbSpec(verb, tool);
        if (isUnsupported(verb, tool)) {
          assert.equal(spec, null, `${verb}×${tool} must stay unsupported`);
          assert.equal(verbs.isVerbSupported(verb, tool), false);
          continue;
        }
        assert.ok(spec, `missing spec for ${verb}×${tool}`);
        assert.equal(verbs.isVerbSupported(verb, tool), true);
        assert.ok(
          ["keycode", "keystroke", "text", "sequence"].includes(spec.type),
          `bad spec type for ${verb}×${tool}: ${spec.type}`,
        );
      }
    }
  });

  test("every verb×tool builds a valid System Events script", () => {
    for (const verb of ALL_VERBS) {
      for (const tool of ALL_TOOLS) {
        const script = verbs.buildVerbScript(verb, tool);
        if (isUnsupported(verb, tool)) {
          assert.equal(script, null, `${verb}×${tool}`);
          continue;
        }
        assert.equal(typeof script, "string", `${verb}×${tool}`);
        assert.match(script, /^tell application "System Events"/);
        assert.match(script, /end tell$/);
      }
    }
  });
});

describe("translation table exact mappings (plan.md)", () => {
  const expectContains = (verb, tool, fragments) => {
    const script = verbs.buildVerbScript(verb, tool);
    for (const f of fragments) {
      assert.ok(
        script.includes(f),
        `${verb}×${tool}: expected "${f}" in:\n${script}`,
      );
    }
  };

  test("accept: claude/cursor Return, codex 'a'", () => {
    expectContains("accept", "claude", ["key code 36"]);
    expectContains("accept", "cursor", ["key code 36"]);
    expectContains("accept", "codex", ["key code 0"]); // IME-safe: key code, not keystroke
    assert.ok(!verbs.buildVerbScript("accept", "codex").includes("using"));
  });

  test("reject: claude Esc, codex 'd', cursor cmd-delete", () => {
    expectContains("reject", "claude", ["key code 53"]);
    expectContains("reject", "codex", ["key code 2"]);
    expectContains("reject", "cursor", ["key code 51 using command down"]);
  });

  test("stop: claude/codex Esc, cursor cmd-shift-delete", () => {
    expectContains("stop", "claude", ["key code 53"]);
    expectContains("stop", "codex", ["key code 53"]);
    expectContains("stop", "cursor", [
      "key code 51 using {command down, shift down}",
    ]);
  });

  test("diff: shift-cmd-D / cmd-opt-B / cmd-E", () => {
    expectContains("diff", "claude", [
      'keystroke "d" using {shift down, command down}',
    ]);
    expectContains("diff", "codex", [
      'keystroke "b" using {command down, option down}',
    ]);
    expectContains("diff", "cursor", ['keystroke "e" using command down']);
  });

  test("new: cmd-N on all tools", () => {
    for (const tool of ALL_TOOLS) {
      expectContains("new", tool, ['keystroke "n" using command down']);
    }
  });

  test("voice: caps lock / ctrl-shift-D / cmd-shift-space", () => {
    expectContains("voice", "claude", ["key code 57"]);
    expectContains("voice", "codex", [
      'keystroke "d" using {control down, shift down}',
    ]);
    expectContains("voice", "cursor", [
      "key code 49 using {command down, shift down}",
    ]);
  });

  test("terminal: ctrl-backtick (key code 50) on all tools", () => {
    for (const tool of ALL_TOOLS) {
      expectContains("terminal", tool, ["key code 50 using control down"]);
    }
  });

  test("mode: shift-cmd-M / text '/permissions'+Return / cmd-period", () => {
    expectContains("mode", "claude", [
      'keystroke "m" using {shift down, command down}',
    ]);
    expectContains("mode", "codex", ['set the clipboard to "/permissions"', "key code 9 using command down", "key code 36"]);
    expectContains("mode", "cursor", ['keystroke "." using command down']);
  });

  test("autonomy_fast: shift-cmd-E / '/fast'+Return / cmd-slash", () => {
    expectContains("autonomy_fast", "claude", [
      'keystroke "e" using {shift down, command down}',
    ]);
    expectContains("autonomy_fast", "codex", [
      'set the clipboard to "/fast"',
      "key code 36",
    ]);
    expectContains("autonomy_fast", "cursor", [
      'keystroke "/" using command down',
    ]);
  });

  test("autonomy_deep: shift-cmd-E / '/plan'+Return / cmd-slash", () => {
    expectContains("autonomy_deep", "claude", [
      'keystroke "e" using {shift down, command down}',
    ]);
    expectContains("autonomy_deep", "codex", [
      'set the clipboard to "/plan"',
      "key code 36",
    ]);
    expectContains("autonomy_deep", "cursor", [
      'keystroke "/" using command down',
    ]);
  });

  test("gemini (Antigravity): keys from the app's own keybinding table", () => {
    expectContains("accept", "gemini", ["key code 36 using option down"]);
    expectContains("reject", "gemini", [
      "key code 51 using {option down, shift down}",
    ]);
    expectContains("stop", "gemini", ['keystroke "c" using control down']);
    expectContains("new", "gemini", ['keystroke "n" using command down']);
    expectContains("voice", "gemini", ['keystroke "m" using control down']);
    expectContains("terminal", "gemini", ["key code 50 using control down"]);
    // model picker: ONLY open it (⌘/); the right dial navigates + commits.
    expectContains("cycle_model", "gemini", ['keystroke "/" using command down']);
    assert.ok(!verbs.buildVerbScript("cycle_model", "gemini").includes("key code 125"));
  });

  test("gemini unsupported verbs are exactly the declared list", () => {
    const got = verbs.UNSUPPORTED_VERBS.map((u) => `${u.verb}×${u.tool}`).sort();
    assert.deepEqual(
      got,
      GEMINI_UNSUPPORTED.map((v) => `${v}×gemini`).sort(),
    );
  });

  test("text verbs press Return AFTER pasting the text", () => {
    const script = verbs.buildVerbScript("mode", "codex");
    const typeIdx = script.indexOf('set the clipboard to "/permissions"');
    const returnIdx = script.indexOf("key code 36");
    assert.ok(typeIdx >= 0 && returnIdx > typeIdx);
  });
});

// ---------------------------------------------------------------------------
// Guard evaluation
// ---------------------------------------------------------------------------

describe("isVerbAllowed — accept/reject", () => {
  for (const verb of ["accept", "reject"]) {
    test(`${verb}: allowed only on needs_input (claude/codex)`, () => {
      for (const tool of ["claude", "codex"]) {
        assert.equal(verbs.isVerbAllowed(verb, tool, ["needs_input"]), true);
        assert.equal(verbs.isVerbAllowed(verb, tool, ["done"]), false);
        assert.equal(verbs.isVerbAllowed(verb, tool, ["thinking"]), false);
        assert.equal(verbs.isVerbAllowed(verb, tool, ["idle"]), false);
        assert.equal(verbs.isVerbAllowed(verb, tool, ["error"]), false);
        assert.equal(verbs.isVerbAllowed(verb, tool, ["empty"]), false);
      }
    });

    test(`${verb}: gemini allows needs_input and thinking (approval is not logged reliably)`, () => {
      assert.equal(verbs.isVerbAllowed(verb, "gemini", ["needs_input"]), true);
      assert.equal(verbs.isVerbAllowed(verb, "gemini", ["thinking"]), true);
      assert.equal(verbs.isVerbAllowed(verb, "gemini", ["done"]), false);
      assert.equal(verbs.isVerbAllowed(verb, "gemini", ["idle"]), false);
      assert.equal(verbs.isVerbAllowed(verb, "gemini", ["error"]), false);
    });

    test(`${verb}: cursor additionally allows done`, () => {
      assert.equal(verbs.isVerbAllowed(verb, "cursor", ["needs_input"]), true);
      assert.equal(verbs.isVerbAllowed(verb, "cursor", ["done"]), true);
      assert.equal(verbs.isVerbAllowed(verb, "cursor", ["thinking"]), false);
      assert.equal(verbs.isVerbAllowed(verb, "cursor", ["idle"]), false);
    });

    test(`${verb}: any matching agent among several is enough`, () => {
      assert.equal(
        verbs.isVerbAllowed(verb, "claude", ["idle", "thinking", "needs_input"]),
        true,
      );
    });
  }
});

describe("isVerbAllowed — stop", () => {
  test("allowed on thinking and needs_input for every tool", () => {
    for (const tool of ALL_TOOLS) {
      assert.equal(verbs.isVerbAllowed("stop", tool, ["thinking"]), true);
      assert.equal(verbs.isVerbAllowed("stop", tool, ["needs_input"]), true);
      assert.equal(verbs.isVerbAllowed("stop", tool, ["done"]), false);
      assert.equal(verbs.isVerbAllowed("stop", tool, ["idle"]), false);
      assert.equal(verbs.isVerbAllowed("stop", tool, ["error"]), false);
    }
  });
});

describe("isVerbAllowed — unguarded verbs", () => {
  const unguarded = [
    "diff",
    "new",
    "voice",
    "terminal",
    "mode",
    "autonomy_fast",
    "autonomy_deep",
  ];
  test("always allowed, even with bridge down or no agents", () => {
    for (const verb of unguarded) {
      for (const tool of ALL_TOOLS) {
        assert.equal(verbs.isVerbAllowed(verb, tool, null), true, `${verb}×${tool}`);
        assert.equal(verbs.isVerbAllowed(verb, tool, []), true);
        assert.equal(verbs.isVerbAllowed(verb, tool, ["idle"]), true);
      }
    }
  });
});

describe("isVerbAllowed — bridge unreachable (null/undefined states)", () => {
  test("accept/reject/stop are suppressed when states are unknown", () => {
    for (const verb of ["accept", "reject", "stop"]) {
      for (const tool of ALL_TOOLS) {
        assert.equal(verbs.isVerbAllowed(verb, tool, null), false, `${verb}×${tool}`);
        assert.equal(verbs.isVerbAllowed(verb, tool, undefined), false);
      }
    }
  });

  test("empty agent list (0 agents) also blocks guarded verbs", () => {
    for (const verb of ["accept", "reject", "stop"]) {
      assert.equal(verbs.isVerbAllowed(verb, "claude", []), false);
    }
  });

  test("evaluateVerbGuard reports a bridge-unreachable reason", () => {
    const res = verbs.evaluateVerbGuard("accept", "claude", null);
    assert.equal(res.allowed, false);
    assert.match(res.reason, /bridge unreachable/);
  });
});

describe("guard input robustness", () => {
  test("accepts bridge agent objects ({slot,state,...})", () => {
    const agents = [
      { slot: 1, state: "idle", title: "a" },
      { slot: 2, state: "needs_input", title: "b" },
    ];
    assert.equal(verbs.isVerbAllowed("accept", "claude", agents), true);
    assert.equal(verbs.isVerbAllowed("stop", "codex", agents), true);
  });

  test("ignores malformed entries without crashing", () => {
    const junk = [null, 42, {}, { state: 7 }, "needs_input"];
    assert.equal(verbs.isVerbAllowed("accept", "claude", junk), true);
    assert.equal(verbs.isVerbAllowed("accept", "claude", [null, {}, 42]), false);
  });

  test("unknown verb or tool is never allowed", () => {
    assert.equal(verbs.isVerbAllowed("explode", "claude", ["needs_input"]), false);
    assert.equal(verbs.isVerbAllowed("accept", "emacs", ["needs_input"]), false);
    assert.equal(verbs.isVerbAllowed("", "", null), false);
  });
});

// ---------------------------------------------------------------------------
// Script builders & helpers
// ---------------------------------------------------------------------------

describe("script builders", () => {
  test("getVerbSpec returns null for unknown verb/tool", () => {
    assert.equal(verbs.getVerbSpec("nope", "claude"), null);
    assert.equal(verbs.getVerbSpec("accept", "vim"), null);
    assert.equal(verbs.buildVerbScript("nope", "claude"), null);
    assert.equal(verbs.buildVerbScript("accept", "vim"), null);
  });

  test("appForTool maps to the desktop app names", () => {
    assert.equal(verbs.appForTool("claude"), "Claude");
    assert.equal(verbs.appForTool("codex"), "ChatGPT");
    assert.equal(verbs.appForTool("cursor"), "Cursor");
    assert.equal(verbs.appForTool("gemini"), "Antigravity");
    assert.equal(verbs.appForTool("emacs"), null);
    assert.equal(verbs.appForTool(undefined), null);
  });

  test("frontmost script queries System Events frontmost process", () => {
    const s = verbs.buildFrontmostScript();
    assert.match(s, /System Events/);
    assert.match(s, /frontmost/);
  });

  test("escapeAppleScriptString escapes quotes and backslashes", () => {
    assert.equal(verbs.escapeAppleScriptString('a"b'), 'a\\"b');
    assert.equal(verbs.escapeAppleScriptString("a\\b"), "a\\\\b");
    assert.equal(verbs.escapeAppleScriptString('\\"'), '\\\\\\"');
  });

  test("notification script embeds escaped message and title", () => {
    const s = verbs.buildNotificationScript('sess "1"', "Vibe");
    assert.match(s, /^display notification /);
    assert.ok(s.includes('sess \\"1\\"'));
    assert.ok(s.includes('with title "Vibe"'));
  });

  test("notification script tolerates null/undefined message", () => {
    const s = verbs.buildNotificationScript(null, undefined);
    assert.match(s, /^display notification ""/);
    assert.ok(s.includes('with title "Vibe Deck"'));
  });

  test("multibyte session names survive escaping (日本語/emoji)", () => {
    const s = verbs.buildNotificationScript("セッション🚀", "Vibe Deck");
    assert.ok(s.includes("セッション🚀"));
  });
});

test("cycle macros compile to open→down→return sequences", () => {
  for (const tool of ["claude", "cursor"]) {
    const script = verbs.buildVerbScript("cycle_model", tool);
    assert.match(script, /delay 0\.35/);
    assert.match(script, /key code 125/);
    assert.match(script, /key code 36/);
  }
  const effort = verbs.buildVerbScript("cycle_effort", "claude");
  assert.match(effort, /keystroke "e" using \{shift down, command down\}/);
  assert.match(effort, /key code 125/);
  // codex falls back to the command menu (no discrete picker hotkey)
  assert.match(verbs.buildVerbScript("cycle_model", "codex"), /keystroke "p"/);
});

// ---------------------------------------------------------------------------
// C2 / I10 — guarded single-script delivery, status guard, IME safety
// ---------------------------------------------------------------------------

describe("buildGuardedVerbScript — frontmost check lives in the SAME script", () => {
  test("every supported verb×tool: check precedes every key step, ends with SENT", () => {
    for (const verb of ALL_VERBS) {
      for (const tool of ALL_TOOLS) {
        const script = verbs.buildGuardedVerbScript(verb, tool);
        if (isUnsupported(verb, tool)) {
          assert.equal(script, null);
          continue;
        }
        const app = verbs.appForTool(tool);
        assert.ok(script.includes(`if fm is not "${app}" then`), `${verb}×${tool}`);
        assert.ok(script.includes('return "MISMATCH:" & fm'));
        assert.match(script, /return "SENT"\nend tell$/);
        const lines = script.split("\n").map((l) => l.trim());
        lines.forEach((l, i) => {
          if (/^(key code|keystroke)/.test(l)) {
            // the guard (4 lines: set fm / if / return / end if) sits right above
            assert.equal(lines[i - 1], "end if", `${verb}×${tool}: unguarded "${l}"`);
          }
        });
      }
    }
  });

  test("single script: no separate frontmost script needed to deliver keys", () => {
    const script = verbs.buildGuardedVerbScript("accept", "claude");
    assert.equal((script.match(/tell application "System Events"/g) || []).length, 1);
  });

  test("clipboard is restored on the mismatch path and at the end (text verbs)", () => {
    const script = verbs.buildGuardedVerbScript("mode", "codex");
    const restores = script.split("if savedClip is not missing value then set the clipboard to savedClip").length - 1;
    assert.ok(restores >= 3, `expected restore on every exit, got ${restores}`);
    assert.ok(script.indexOf("MISMATCH") < script.indexOf('return "SENT"'));
  });

  test("verbs without text never touch the clipboard", () => {
    assert.ok(!verbs.buildGuardedVerbScript("accept", "claude").includes("clipboard"));
  });

  test("unknown verb/tool and unsupported pair give null", () => {
    assert.equal(verbs.buildGuardedVerbScript("nope", "claude"), null);
    assert.equal(verbs.buildGuardedVerbScript("diff", "gemini"), null);
  });

  test("parseGuardedResult", () => {
    assert.deepEqual(verbs.parseGuardedResult("SENT\n"), { sent: true, frontmost: null });
    assert.deepEqual(verbs.parseGuardedResult("MISMATCH:Safari"), { sent: false, frontmost: "Safari" });
    assert.equal(verbs.parseGuardedResult("").sent, false);
    assert.equal(verbs.parseGuardedResult(null).sent, false);
  });
});

describe("IME safety (I10)", () => {
  test("modifier-less single characters compile to key codes", () => {
    const a = verbs.buildVerbScript("accept", "codex");
    const d = verbs.buildVerbScript("reject", "codex");
    assert.ok(a.includes("key code 0") && !a.includes("keystroke"));
    assert.ok(d.includes("key code 2") && !d.includes("keystroke"));
  });

  test("text steps paste via clipboard and never keystroke the string", () => {
    for (const [verb, text] of [["mode", "/permissions"], ["autonomy_fast", "/fast"], ["autonomy_deep", "/plan"]]) {
      const s = verbs.buildVerbScript(verb, "codex");
      assert.ok(s.includes(`set the clipboard to "${text}"`));
      assert.ok(!s.includes(`keystroke "${text}"`));
      assert.ok(s.includes("key code 9 using command down"));
      assert.ok(s.indexOf("key code 9") < s.indexOf("key code 36"));
    }
  });

  test("clipboard text is AppleScript-escaped", () => {
    // via a synthetic check on the escape function used by the compiler
    assert.equal(verbs.escapeAppleScriptString('/a"b'), '/a\\"b');
  });
});

describe("evaluateStatusGuard — bridge / freshness / visible lanes", () => {
  const now = 1_000_000;
  const status = (over = {}) => ({
    bridge: "ok",
    updatedAt: now - 500,
    agents: [{ slot: 2, state: "needs_input" }],
    ...over,
  });

  test("healthy fresh status with a visible needs_input is allowed", () => {
    for (const tool of ALL_TOOLS) {
      for (const verb of ["accept", "reject", "stop"]) {
        assert.equal(verbs.evaluateStatusGuard(verb, tool, status(), now).allowed, true, `${verb}×${tool}`);
      }
    }
  });

  test("bridge not ok (degraded/offline) is denied", () => {
    for (const b of ["degraded", "offline", undefined, ""]) {
      const r = verbs.evaluateStatusGuard("accept", "claude", status({ bridge: b }), now);
      assert.equal(r.allowed, false, String(b));
      assert.match(r.reason, /bridge status/);
    }
  });

  test("updatedAt older than 5s (or missing / bogus) is denied", () => {
    assert.equal(verbs.evaluateStatusGuard("accept", "claude", status({ updatedAt: now - 5001 }), now).allowed, false);
    assert.equal(verbs.evaluateStatusGuard("accept", "claude", status({ updatedAt: now - 4999 }), now).allowed, true);
    assert.equal(verbs.evaluateStatusGuard("accept", "claude", status({ updatedAt: undefined }), now).allowed, false);
    assert.equal(verbs.evaluateStatusGuard("accept", "claude", status({ updatedAt: "x" }), now).allowed, false);
    assert.equal(verbs.evaluateStatusGuard("accept", "claude", status({ updatedAt: now + 60_000 }), now).allowed, false);
  });

  test("needs_input on invisible slots 6-8 does not authorize anything", () => {
    for (const slot of [6, 7, 8, 0, -1, 99]) {
      const st = status({ agents: [{ slot, state: "needs_input" }, { slot: 1, state: "idle" }] });
      for (const tool of ALL_TOOLS) {
        for (const verb of ["accept", "reject", "stop"]) {
          assert.equal(verbs.evaluateStatusGuard(verb, tool, st, now).allowed, false, `${verb}×${tool} slot ${slot}`);
        }
      }
    }
  });

  test("gemini still allows accept/reject on a visible thinking lane, but not on hidden", () => {
    const vis = status({ agents: [{ slot: 3, state: "thinking" }] });
    const hid = status({ agents: [{ slot: 7, state: "thinking" }] });
    assert.equal(verbs.evaluateStatusGuard("accept", "gemini", vis, now).allowed, true);
    assert.equal(verbs.evaluateStatusGuard("reject", "gemini", vis, now).allowed, true);
    assert.equal(verbs.evaluateStatusGuard("accept", "gemini", hid, now).allowed, false);
    // gemini rules also require a healthy, fresh bridge
    assert.equal(verbs.evaluateStatusGuard("accept", "gemini", { ...vis, bridge: "degraded" }, now).allowed, false);
    assert.equal(verbs.evaluateStatusGuard("accept", "gemini", { ...vis, updatedAt: now - 9000 }, now).allowed, false);
  });

  test("null status = bridge unreachable = denied; unguarded verbs pass", () => {
    assert.equal(verbs.evaluateStatusGuard("accept", "claude", null, now).allowed, false);
    assert.equal(verbs.evaluateStatusGuard("new", "claude", null, now).allowed, true);
  });
});

// ---------------------------------------------------------------------------
// Single-profile deck: hotkey parsing / per-tool key resolution / dial verbs
// ---------------------------------------------------------------------------

describe("Studio hotkey notation", () => {
  test("modifiers + letter → layout-aware keystroke", () => {
    assert.deepEqual(verbs.parseHotkey("⇧  ⌘  B"), {
      type: "keystroke",
      chars: "b",
      modifiers: ["shift", "command"],
    });
    assert.deepEqual(verbs.parseHotkey("⌘  ;").chars, ";");
    assert.deepEqual(verbs.parseHotkey("⌘  ⌥  [").modifiers, ["command", "option"]);
  });
  test("named keys → key codes", () => {
    assert.deepEqual(verbs.parseHotkey("⌃  Return"), {
      type: "keycode",
      code: 36,
      modifiers: ["control"],
    });
    assert.equal(verbs.parseHotkey("⌥  ↓").code, 125);
    assert.equal(verbs.parseHotkey("⌃  Tab").code, 48);
    assert.equal(verbs.parseHotkey("↑").code, 126);
  });
  test("garbage is rejected (sends nothing)", () => {
    for (const bad of ["", "⌘", "foo bar", "⌘  AB", null, 42]) {
      assert.equal(verbs.parseHotkey(bad), null, String(bad));
    }
  });
});

describe("per-tool deck keys", () => {
  const param = {
    icon: "fallback",
    perTool: {
      claude: { verb: "cycle_effort", icon: "effort" },
      codex: { kind: "text", text: "/plan", enter: true, icon: "plan" },
      cursor: { kind: "hotkey", hotkey: "⌘  I", icon: "composer" },
    },
  };
  test("resolves verb / text / hotkey by active tool", () => {
    assert.deepEqual(verbs.resolveKeySpec(param, "claude"), { verb: "cycle_effort", icon: "effort" });
    assert.deepEqual(verbs.resolveKeySpec(param, "codex").step, {
      type: "text",
      text: "/plan",
      pressReturn: true,
    });
    assert.equal(verbs.resolveKeySpec(param, "cursor").step.chars, "i");
    assert.equal(verbs.resolveKeySpec(param, "gemini"), null);
  });
  test("common keys ignore the tool; icon follows the zone", () => {
    const common = { kind: "hotkey", hotkey: "⌘  ,", icon: "settings" };
    assert.equal(verbs.resolveKeySpec(common, "gemini").step.chars, ",");
    assert.equal(verbs.iconForKey(param, "codex"), "plan");
    assert.equal(verbs.iconForKey(param, "gemini"), "fallback");
    assert.equal(verbs.iconForKey(common, "claude"), "settings");
  });
  test("unknown verbs never resolve", () => {
    assert.equal(verbs.resolveKeySpec({ verb: "rm_rf" }, "claude"), null);
  });
  test("guarded step script checks the frontmost app before the key", () => {
    const src = verbs.buildGuardedStepScript(verbs.parseHotkey("⌘  ;"), "cursor");
    assert.ok(src.indexOf('if fm is not "Cursor"') < src.indexOf('keystroke ";"'));
  });
});

describe("dial verbs", () => {
  test("every dial gesture maps for every tool and is unguarded", () => {
    for (const verb of verbs.DIAL_VERBS) {
      for (const tool of ALL_TOOLS) {
        assert.ok(verbs.getVerbSpec(verb, tool), `${verb}×${tool}`);
      }
      assert.equal(verbs.GUARDED_VERBS.includes(verb), false);
    }
  });
});
