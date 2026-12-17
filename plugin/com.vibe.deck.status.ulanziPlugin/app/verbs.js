/**
 * Vibe Deck — verb translation table, state guards, osascript builders.
 *
 * Pure logic only (no I/O, no child_process, no timers) so it can be unit
 * tested with `node --test`. plugin.js owns all side effects.
 *
 * Key steps are described declaratively and compiled to an osascript
 * (AppleScript / System Events) source string:
 *   - { type: "keycode",  code: 36, modifiers: ["command"] }
 *   - { type: "keystroke", chars: "a", modifiers: ["shift", "command"] }
 *   - { type: "text", text: "/plan", pressReturn: true }
 *
 * Safety design:
 *   - Frontmost-app check and key delivery happen inside ONE osascript
 *     (buildGuardedVerbScript), so focus cannot change between the two.
 *   - Modifier-less single characters are sent as key codes (an active
 *     Japanese IME would otherwise swallow / garble them).
 *   - Text is delivered by clipboard paste (⌘V), which bypasses the IME;
 *     the previous clipboard is saved and restored.
 */
"use strict";

const TOOLS = Object.freeze(["claude", "codex", "cursor", "gemini"]);

const TOOL_APP = Object.freeze({
  claude: "Claude",
  codex: "ChatGPT",
  cursor: "Cursor",
  gemini: "Antigravity",
});

/** The only app names the plugin may ever activate / address (exact match). */
const ALLOWED_APPS = Object.freeze(Object.values(TOOL_APP));

function isAllowedApp(name) {
  return typeof name === "string" && ALLOWED_APPS.includes(name);
}

// System Events key codes (US ANSI, layout independent).
const KEY_CODE = Object.freeze({
  RETURN: 36,
  ESC: 53,
  DELETE: 51, // backspace (⌫)
  SPACE: 49,
  BACKTICK: 50, // ` / ~ physical key
  CAPS_LOCK: 57,
  DOWN: 125,
  UP: 126,
  LEFT: 123,
  RIGHT: 124,
  TAB: 48,
  V: 9,
});

// ANSI physical key codes for modifier-less single characters (layout
// independent, IME independent).
const CHAR_KEY_CODE = Object.freeze({
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12,
  w: 13, e: 14, r: 15, y: 16, t: 17, o: 31, u: 32, i: 34, p: 35, l: 37,
  j: 38, k: 40, n: 45, m: 46,
  "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "9": 25, "7": 26,
  "8": 28, "0": 29,
  "/": 44, ".": 47,
});

const MODIFIER_SUFFIX = Object.freeze({
  command: "command down",
  shift: "shift down",
  option: "option down",
  control: "control down",
});

function keycode(code, modifiers = []) {
  return { type: "keycode", code, modifiers };
}

function keystroke(chars, modifiers = []) {
  return { type: "keystroke", chars, modifiers };
}

function text(str) {
  return { type: "text", text: str, pressReturn: true };
}

/**
 * Multi-step macro inside ONE osascript (menu → arrow → confirm).
 * items: { step, delayAfter } — delayAfter in seconds after that step.
 */
function seq(...items) {
  return { type: "sequence", items };
}

/**
 * verb × tool → key step. Source of truth: plan.md「翻訳テーブル」.
 * Every verb lists every tool; `null` = the tool has no such shortcut
 * (UNSUPPORTED_VERBS) and the plugin sends nothing (verified by tests).
 */
const VERB_TABLE = Object.freeze({
  accept: {
    claude: keycode(KEY_CODE.RETURN),
    codex: keystroke("a"),
    cursor: keycode(KEY_CODE.RETURN),

    gemini: keycode(KEY_CODE.RETURN, ["option"]), // acceptAgentStep ⌥↩
  },
  reject: {
    claude: keycode(KEY_CODE.ESC),
    codex: keystroke("d"),
    cursor: keycode(KEY_CODE.DELETE, ["command"]),

    gemini: keycode(KEY_CODE.DELETE, ["option", "shift"]), // rejectAgentStep ⌥⇧⌫
  },
  stop: {
    claude: keycode(KEY_CODE.ESC),
    codex: keycode(KEY_CODE.ESC),
    cursor: keycode(KEY_CODE.DELETE, ["command", "shift"]),

    gemini: keystroke("c", ["control"]), // cancelInvocation (macOS) ⌃C
  },
  diff: {
    claude: keystroke("d", ["shift", "command"]),
    codex: keystroke("b", ["command", "option"]),
    cursor: keystroke("e", ["command"]),

    gemini: null, // Antigravity has no diff shortcut (ui keybinding table) — unsupported
  },
  new: {
    claude: keystroke("n", ["command"]),
    codex: keystroke("n", ["command"]),
    cursor: keystroke("n", ["command"]),

    gemini: keystroke("n", ["command"]), // openNewConversation ⌘N
  },
  voice: {
    claude: keycode(KEY_CODE.CAPS_LOCK), // ⇪ — 環境依存で不安定（既知・plan.md）
    codex: keystroke("d", ["control", "shift"]),
    cursor: keycode(KEY_CODE.SPACE, ["command", "shift"]),

    gemini: keystroke("m", ["control"]), // toggleVoiceRecording ⌃M
  },
  terminal: {
    claude: keycode(KEY_CODE.BACKTICK, ["control"]),
    codex: keycode(KEY_CODE.BACKTICK, ["control"]),
    cursor: keycode(KEY_CODE.BACKTICK, ["control"]),

    gemini: keycode(KEY_CODE.BACKTICK, ["control"]), // toggleBottomPane ⌃` (also ⌘J)
  },
  mode: {
    claude: keystroke("m", ["shift", "command"]),
    codex: text("/permissions"),
    cursor: keystroke(".", ["command"]),

    gemini: null, // no mode shortcut (Planning/Fast is a menu) — unsupported
  },
  autonomy_fast: {
    claude: keystroke("e", ["shift", "command"]),
    codex: text("/fast"),
    cursor: keystroke("/", ["command"]),

    gemini: null, // no autonomy shortcut — unsupported
  },
  autonomy_deep: {
    claude: keystroke("e", ["shift", "command"]),
    codex: text("/plan"),
    cursor: keystroke("/", ["command"]),

    gemini: null, // no autonomy shortcut — unsupported
  },
  // Press-to-cycle: open the picker, step to the next entry, confirm.
  // Dials cannot run macros (Studio limits knobs to single hotkeys), so
  // real switching lives on keys. Codex has no discrete picker hotkey —
  // its key opens the command menu instead (documented).
  cycle_model: {
    claude: seq(
      { step: keystroke("i", ["shift", "command"]), delayAfter: 0.35 },
      { step: keycode(KEY_CODE.DOWN), delayAfter: 0.12 },
      { step: keycode(KEY_CODE.RETURN) },
    ),
    codex: keystroke("p", ["shift", "command"]),
    cursor: seq(
      { step: keystroke("/", ["command"]), delayAfter: 0.35 },
      { step: keycode(KEY_CODE.DOWN), delayAfter: 0.12 },
      { step: keycode(KEY_CODE.RETURN) },
    ),

    // toggleModelSelector ⌘/ — opens the picker; the right dial (↑/↓/Return) picks.
    gemini: keystroke("/", ["command"]),
  },
  cycle_effort: {
    claude: seq(
      { step: keystroke("e", ["shift", "command"]), delayAfter: 0.35 },
      { step: keycode(KEY_CODE.DOWN), delayAfter: 0.12 },
      { step: keycode(KEY_CODE.RETURN) },
    ),
    codex: keystroke("p", ["shift", "command"]),
    cursor: keystroke("/", ["command"]),

    gemini: null, // no effort control — unsupported
  },
  // --- Dial gestures (forwarded by the dial-hotkeys resident via the bridge).
  // Studio allows one stock hotkey per knob gesture and never routes knobs to
  // plugins, so tool-specific dial meaning lives here, keyed by the ACTIVE tool.
  tool_press: {
    claude: keystroke("e", ["shift", "command"]), // effort picker
    codex: keystroke("p", ["shift", "command"]), // command menu
    cursor: keystroke("/", ["command"]), // model picker
    gemini: keystroke("/", ["command"]), // toggleModelSelector
  },
  session_prev: {
    claude: keycode(KEY_CODE.TAB, ["control", "shift"]),
    codex: keystroke("[", ["command"]),
    cursor: keystroke("[", ["command"]),
    gemini: keycode(KEY_CODE.UP, ["option"]), // conversation.selectPrevious
  },
  session_next: {
    claude: keycode(KEY_CODE.TAB, ["control"]),
    codex: keystroke("]", ["command"]),
    cursor: keystroke("]", ["command"]),
    gemini: keycode(KEY_CODE.DOWN, ["option"]), // conversation.selectNext
  },
  session_press: {
    claude: keystroke("m", ["shift", "command"]), // mode menu
    codex: keystroke("g", ["command"]), // history
    cursor: keystroke(".", ["command"]), // mode menu
    gemini: keystroke("k", ["command"]), // conversation picker
  },
});

/** Dial gestures → verb (the bridge allowlists the same four names). */
const DIAL_VERBS = Object.freeze([
  "tool_press",
  "session_prev",
  "session_next",
  "session_press",
]);

const VERBS = Object.freeze(Object.keys(VERB_TABLE));

/** verb × tool pairs that are deliberately unsupported (no shortcut exists). */
const UNSUPPORTED_VERBS = Object.freeze(
  VERBS.flatMap((verb) =>
    TOOLS.filter((tool) => VERB_TABLE[verb][tool] === null).map((tool) => ({
      verb,
      tool,
    })),
  ),
);

/**
 * Guard rules (plan.md「状態ガード」):
 *  - accept / reject : allowed only when some agent is `needs_input`
 *                      (cursor additionally allows `done`)
 *  - stop            : allowed only when some agent is `thinking` or `needs_input`
 *  - everything else : always allowed (still auto-focused by the caller)
 *  - bridge unreachable (agentStates == null): guarded verbs are DENIED.
 */
const GUARDED_VERBS = Object.freeze(["accept", "reject", "stop"]);

function isValidTool(tool) {
  return TOOLS.includes(tool);
}

function isValidVerb(verb) {
  return Object.prototype.hasOwnProperty.call(VERB_TABLE, verb);
}

function appForTool(tool) {
  return TOOL_APP[tool] || null;
}

/** Normalize agentStates input into an array of state strings. */
function normalizeStates(agentStates) {
  if (agentStates == null) return null; // bridge unreachable / unknown
  const list = Array.isArray(agentStates) ? agentStates : [agentStates];
  const out = [];
  for (const entry of list) {
    if (typeof entry === "string") {
      out.push(entry);
    } else if (entry && typeof entry === "object" && typeof entry.state === "string") {
      out.push(entry.state);
    }
    // silently skip malformed entries — they can never satisfy a guard
  }
  return out;
}

function allowedStatesFor(verb, tool) {
  if (verb === "accept" || verb === "reject") {
    if (tool === "cursor") return ["needs_input", "done"];
    // Antigravity does not log its approval prompt reliably, so a running
    // turn may be the one waiting — allow thinking too (⌥↩/⌥⇧⌫ are no-ops
    // when nothing is pending).
    if (tool === "gemini") return ["needs_input", "thinking"];
    return ["needs_input"];
  }
  if (verb === "stop") {
    return ["thinking", "needs_input"];
  }
  return null; // unguarded
}

/**
 * Detailed guard evaluation.
 * @param {string} verb
 * @param {string} tool
 * @param {Array|null|undefined} agentStates - array of state strings or
 *   objects with a `state` field; null/undefined means bridge unreachable.
 * @returns {{ allowed: boolean, reason: string }}
 */
function evaluateVerbGuard(verb, tool, agentStates) {
  if (!isValidVerb(verb)) {
    return { allowed: false, reason: `unknown verb "${verb}"` };
  }
  if (!isValidTool(tool)) {
    return { allowed: false, reason: `unknown tool "${tool}"` };
  }
  const allowedStates = allowedStatesFor(verb, tool);
  if (allowedStates === null) {
    return { allowed: true, reason: "unguarded verb" };
  }
  const states = normalizeStates(agentStates);
  if (states === null) {
    return {
      allowed: false,
      reason: `bridge unreachable — guarded verb "${verb}" suppressed`,
    };
  }
  const hit = states.find((s) => allowedStates.includes(s));
  if (hit) {
    return { allowed: true, reason: `agent state "${hit}" permits "${verb}"` };
  }
  return {
    allowed: false,
    reason: `no agent in [${allowedStates.join(", ")}] (saw: ${
      states.length ? states.join(", ") : "none"
    })`,
  };
}

/** Boolean guard wrapper (plan.md §プラグイン新機能 4). */
function isVerbAllowed(verb, tool, agentStates) {
  return evaluateVerbGuard(verb, tool, agentStates).allowed;
}

/** A status snapshot older than this (or from a future clock) is not trusted. */
const STATUS_MAX_AGE_MS = 5000;
/** Only lanes the deck actually paints (slot 1..5) may authorize a keypress. */
const VISIBLE_SLOTS = 5;

/**
 * Full-status guard used by the plugin: on top of the per-state rules it
 * requires bridge === "ok", a fresh updatedAt, and only looks at the
 * visible lanes (slot 1..5) — a needs_input parked on hidden slot 6-8
 * must never authorize a keypress.
 *
 * @param {string} verb
 * @param {string} tool
 * @param {{bridge?: string, updatedAt?: number, agents?: Array}|null|undefined} status
 * @param {number} [nowMs]
 */
function evaluateStatusGuard(verb, tool, status, nowMs = Date.now()) {
  if (!isValidVerb(verb)) return { allowed: false, reason: `unknown verb "${verb}"` };
  if (!isValidTool(tool)) return { allowed: false, reason: `unknown tool "${tool}"` };
  if (allowedStatesFor(verb, tool) === null) {
    return { allowed: true, reason: "unguarded verb" };
  }
  if (!status || typeof status !== "object") {
    return {
      allowed: false,
      reason: `bridge unreachable — guarded verb "${verb}" suppressed`,
    };
  }
  if (status.bridge !== "ok") {
    return {
      allowed: false,
      reason: `bridge status is "${status.bridge}" (not ok) — "${verb}" suppressed`,
    };
  }
  const updatedAt = Number(status.updatedAt);
  if (!Number.isFinite(updatedAt) || Math.abs(nowMs - updatedAt) > STATUS_MAX_AGE_MS) {
    return {
      allowed: false,
      reason: `status is stale or has no updatedAt — "${verb}" suppressed`,
    };
  }
  const agents = Array.isArray(status.agents) ? status.agents : [];
  const visible = agents.filter((a) => {
    const slot = Number(a && a.slot);
    return Number.isInteger(slot) && slot >= 1 && slot <= VISIBLE_SLOTS;
  });
  return evaluateVerbGuard(verb, tool, visible);
}

/** Escape a JS string for embedding inside an AppleScript double-quoted literal. */
function escapeAppleScriptString(str) {
  return String(str).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function modifiersClause(modifiers) {
  if (!Array.isArray(modifiers) || modifiers.length === 0) return "";
  const parts = modifiers.map((m) => {
    const suffix = MODIFIER_SUFFIX[m];
    if (!suffix) throw new Error(`unknown modifier "${m}"`);
    return suffix;
  });
  return parts.length === 1
    ? ` using ${parts[0]}`
    : ` using {${parts.join(", ")}}`;
}

/** Compile one key step into System Events statement line(s). */
function stepToLines(step) {
  if (!step || typeof step !== "object") {
    throw new Error("invalid key step");
  }
  if (step.type === "keycode") {
    if (!Number.isInteger(step.code) || step.code < 0) {
      throw new Error(`invalid key code: ${step.code}`);
    }
    return [`key code ${step.code}${modifiersClause(step.modifiers)}`];
  }
  if (step.type === "keystroke") {
    if (typeof step.chars !== "string" || step.chars.length === 0) {
      throw new Error("keystroke requires non-empty chars");
    }
    const hasMods = Array.isArray(step.modifiers) && step.modifiers.length > 0;
    if (!hasMods && Object.prototype.hasOwnProperty.call(CHAR_KEY_CODE, step.chars)) {
      return [`key code ${CHAR_KEY_CODE[step.chars]}`];
    }
    return [
      `keystroke "${escapeAppleScriptString(step.chars)}"${modifiersClause(step.modifiers)}`,
    ];
  }
  if (step.type === "text") {
    if (typeof step.text !== "string" || step.text.length === 0) {
      throw new Error("text step requires non-empty text");
    }
    // Paste instead of typing: ⌘V never goes through the input method.
    // savedClip is set up / restored by the script wrapper.
    const lines = [
      `set the clipboard to "${escapeAppleScriptString(step.text)}"`,
      "delay 0.05",
      `key code ${KEY_CODE.V} using command down`,
    ];
    if (step.pressReturn) {
      lines.push("delay 0.1", `key code ${KEY_CODE.RETURN}`);
    }
    return lines;
  }
  if (step.type === "sequence") {
    if (!Array.isArray(step.items) || step.items.length === 0) {
      throw new Error("sequence requires items");
    }
    const lines = [];
    for (const item of step.items) {
      lines.push(...stepToLines(item.step));
      const d = Number(item.delayAfter);
      if (Number.isFinite(d) && d > 0) lines.push(`delay ${d}`);
    }
    return lines;
  }
  throw new Error(`unknown key step type "${step.type}"`);
}

/** Wrap System Events statements into a complete osascript source string. */
function buildSystemEventsScript(lines) {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new Error("buildSystemEventsScript requires at least one line");
  }
  return [
    'tell application "System Events"',
    ...lines.map((l) => `  ${l}`),
    "end tell",
  ].join("\n");
}

/** true when verb×tool has a real key mapping (false for unsupported / unknown). */
function isVerbSupported(verb, tool) {
  return getVerbSpec(verb, tool) !== null;
}

/** Look up the key step for verb×tool. Returns null when undefined. */
function getVerbSpec(verb, tool) {
  if (!isValidVerb(verb) || !isValidTool(tool)) return null;
  return VERB_TABLE[verb][tool] || null;
}

/** true when the step (or any nested step) pastes text through the clipboard. */
function usesClipboard(step) {
  if (!step) return false;
  if (step.type === "text") return true;
  if (step.type === "sequence") return step.items.some((i) => usesClipboard(i.step));
  return false;
}

/**
 * Build the full osascript source that sends the key(s) for verb×tool.
 * Returns null for unknown verb/tool (caller logs and aborts).
 * Unguarded: no frontmost check (kept for tests / documentation).
 */
function buildVerbScript(verb, tool) {
  const spec = getVerbSpec(verb, tool);
  if (!spec) return null;
  const lines = stepToLines(spec);
  if (!usesClipboard(spec)) return buildSystemEventsScript(lines);
  return buildSystemEventsScript([
    "set savedClip to missing value",
    "try",
    "  set savedClip to (the clipboard as record)",
    "end try",
    ...lines,
    "delay 0.15",
    "if savedClip is not missing value then set the clipboard to savedClip",
  ]);
}

/**
 * The ONLY script the plugin uses to send accept/reject/etc: the frontmost
 * process name is verified inside the same osascript that delivers the keys
 * (and again before every key step), so the focus cannot move to another
 * app in between. Result on stdout: "SENT" or "MISMATCH:<frontmost name>".
 * The clipboard (if used) is restored on every exit path.
 */
function buildGuardedVerbScript(verb, tool) {
  return buildGuardedStepScript(getVerbSpec(verb, tool), tool);
}

/** Same guarded delivery for an arbitrary key step (deck keys, hotkeys). */
function buildGuardedStepScript(spec, tool) {
  const app = appForTool(tool);
  if (!spec || !app) return null;
  const clip = usesClipboard(spec);
  const restore = clip
    ? ["if savedClip is not missing value then set the clipboard to savedClip"]
    : [];
  const check = [
    "set fm to name of first application process whose frontmost is true",
    `if fm is not "${app}" then`,
    ...restore.map((l) => `  ${l}`),
    '  return "MISMATCH:" & fm',
    "end if",
  ];
  const body = [];
  for (const line of stepToLines(spec)) {
    if (/^(key code|keystroke)/.test(line)) body.push(...check);
    body.push(line);
  }
  const head = clip
    ? [
        "set savedClip to missing value",
        "try",
        "  set savedClip to (the clipboard as record)",
        "end try",
      ]
    : [];
  const tail = clip ? ["delay 0.15", ...restore] : [];
  return buildSystemEventsScript([
    ...head,
    ...body,
    ...tail,
    'return "SENT"',
  ]);
}

// --- Studio hotkey notation ("⇧  ⌘  B", "⌃  Return", "⌘  ⌥  [") -------------

const HOTKEY_MODIFIERS = Object.freeze({
  "⌘": "command",
  "⇧": "shift",
  "⌥": "option",
  "⌃": "control",
});

const HOTKEY_NAMED_KEYS = Object.freeze({
  return: KEY_CODE.RETURN,
  enter: KEY_CODE.RETURN,
  tab: KEY_CODE.TAB,
  space: KEY_CODE.SPACE,
  esc: KEY_CODE.ESC,
  escape: KEY_CODE.ESC,
  "⌫": KEY_CODE.DELETE,
  delete: KEY_CODE.DELETE,
  "↑": KEY_CODE.UP,
  "↓": KEY_CODE.DOWN,
  "←": KEY_CODE.LEFT,
  "→": KEY_CODE.RIGHT,
  "`": KEY_CODE.BACKTICK,
});

/**
 * Compile a Studio hotkey string into a key step. Named keys (arrows,
 * Return, Tab …) become key codes; a single character becomes a keystroke
 * (layout-aware, so ";" "[" "," land right on JIS keyboards too). Returns
 * null for anything it does not understand — callers send nothing then.
 */
function parseHotkey(str) {
  if (typeof str !== "string") return null;
  const parts = str.split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  const modifiers = [];
  let main = null;
  for (const part of parts) {
    const mod = HOTKEY_MODIFIERS[part];
    if (mod) {
      if (!modifiers.includes(mod)) modifiers.push(mod);
      continue;
    }
    if (main !== null) return null; // two non-modifier keys — not a hotkey
    main = part;
  }
  if (main === null) return null;
  const named = HOTKEY_NAMED_KEYS[main.toLowerCase()];
  if (named !== undefined) return keycode(named, modifiers);
  if ([...main].length !== 1) return null;
  return keystroke(main.toLowerCase(), modifiers);
}

/**
 * Resolve what a deck key does for `tool`. Key params come from the profile
 * (layout-spec.mjs): either a common spec or `perTool[tool]`. Shapes:
 *   { verb }                    → named verb (VERB_TABLE)
 *   { kind: "hotkey", hotkey }  → parsed Studio hotkey
 *   { kind: "text", text, enter } → clipboard paste (+ Return when enter)
 * Returns { verb } | { step } | null.
 */
function resolveKeySpec(param, tool) {
  if (!param || typeof param !== "object") return null;
  const spec =
    param.perTool && typeof param.perTool === "object" ? param.perTool[tool] : param;
  if (!spec || typeof spec !== "object") return null;
  if (typeof spec.verb === "string" && spec.verb) {
    return isValidVerb(spec.verb) ? { verb: spec.verb, icon: spec.icon || param.icon } : null;
  }
  if (spec.kind === "hotkey") {
    const step = parseHotkey(spec.hotkey);
    return step ? { step, icon: spec.icon || param.icon } : null;
  }
  if (spec.kind === "text" && typeof spec.text === "string" && spec.text) {
    return {
      step: { type: "text", text: spec.text, pressReturn: Boolean(spec.enter) },
      icon: spec.icon || param.icon,
    };
  }
  return null;
}

/** Icon id a key shows for `tool` (perTool zone keys change icon per tool). */
function iconForKey(param, tool) {
  if (!param || typeof param !== "object") return "";
  const spec = param.perTool && typeof param.perTool === "object" ? param.perTool[tool] : null;
  // Legacy profiles carry no icon param: verb names double as icon ids.
  const legacy = { cycle_model: "model", cycle_effort: "effort" };
  const verb = typeof param.verb === "string" ? param.verb : "";
  return String((spec && spec.icon) || param.icon || legacy[verb] || verb || "");
}

/** Parse the stdout of a guarded script. */
function parseGuardedResult(out) {
  const text = String(out == null ? "" : out).trim();
  if (text === "SENT") return { sent: true, frontmost: null };
  if (text.startsWith("MISMATCH:")) {
    return { sent: false, frontmost: text.slice("MISMATCH:".length) };
  }
  return { sent: false, frontmost: null, error: `unexpected result: ${text.slice(0, 80)}` };
}

/** osascript source returning the frontmost application process name. */
function buildFrontmostScript() {
  return 'tell application "System Events" to get name of first application process whose frontmost is true';
}

/** osascript source showing a macOS notification (dial.lane session display). */
function buildNotificationScript(message, title) {
  const msg = escapeAppleScriptString(message == null ? "" : String(message));
  const ttl = escapeAppleScriptString(title == null ? "Vibe Deck" : String(title));
  return `display notification "${msg}" with title "${ttl}"`;
}

module.exports = {
  TOOLS,
  VERBS,
  GUARDED_VERBS,
  UNSUPPORTED_VERBS,
  VERB_TABLE,
  KEY_CODE,
  ALLOWED_APPS,
  isAllowedApp,
  appForTool,
  isValidTool,
  isValidVerb,
  allowedStatesFor,
  normalizeStates,
  evaluateVerbGuard,
  isVerbAllowed,
  escapeAppleScriptString,
  getVerbSpec,
  isVerbSupported,
  buildVerbScript,
  buildGuardedVerbScript,
  buildGuardedStepScript,
  parseHotkey,
  resolveKeySpec,
  iconForKey,
  DIAL_VERBS,
  parseGuardedResult,
  evaluateStatusGuard,
  STATUS_MAX_AGE_MS,
  VISIBLE_SLOTS,
  CHAR_KEY_CODE,
  buildSystemEventsScript,
  buildFrontmostScript,
  buildNotificationScript,
};
