#!/usr/bin/env node
/**
 * Vibe Deck OS — unified layout spec (single source of truth for wiring).
 *
 * Shared between wire-deck.mjs (installs into ProfilesV2) and
 * build-presets.mjs (repo-bundled presets).
 *
 * ONE profile ("Vibe Deck") serves all four tools (Claude Code / Codex /
 * Cursor / Gemini). Every control key is a vibe plugin action whose
 * ActionParam carries what it does — either one common spec or `perTool`
 * (the Page 4/5 tool zones, Help). The plugin resolves it against the
 * ACTIVE tool held by the bridge and repaints the key icon in that tool's
 * theme, so switching tools never reloads a profile (Studio has no API for
 * that; the old relaunch path cost ~10 s per switch).
 *
 * Action UUIDs / ActionParam shapes here must match plan.md exactly —
 * the plugin (plugin.js) implements the same contract.
 */
import { randomUUID } from "node:crypto";

export const VIBE_PLUGIN = Object.freeze({
  Name: "Vibe Deck Status",
  UUID: "com.vibe.deck.status",
  Version: "1.2.0",
});

export const ACTIONS = Object.freeze({
  agent: "com.vibe.deck.status.agent",
  verb: "com.vibe.deck.status.verb",
  refresh: "com.vibe.deck.status.refresh",
  dialTool: "com.vibe.deck.status.dial.tool",
});

/** The single deck profile. */
export const DECK_PROFILE = "Vibe Deck";

/** Tool order the left dial / Tool key cycles through (bridge TOOL_RING). */
export const TOOL_RING = Object.freeze(["claude", "codex", "cursor", "gemini"]);

export const TOOLS = Object.freeze({
  claude: {
    app: "/Applications/Claude.app",
    theme: "claude",
    legacyProfile: "Vibe · Claude Code",
  },
  codex: {
    app: "/Applications/ChatGPT.app",
    theme: "codex",
    legacyProfile: "Codex_D200X",
  },
  cursor: {
    app: "/Applications/Cursor.app",
    theme: "cursor",
    legacyProfile: "Vibe · Cursor",
  },
  gemini: {
    app: "/Applications/Antigravity.app",
    theme: "gemini",
    legacyProfile: "Vibe · Gemini",
  },
});

/** Agent lane — top row y=0 on EVERY page, slots 1..5. */
export const AGENT_SLOTS = Object.freeze([1, 2, 3, 4, 5]);

/** Tool-specific Help hotkey (Page 4 / 3_1). */
export const HELP_HOTKEYS = Object.freeze({
  cursor: "⇧  ⌘  P",
  codex: "⇧  ⌘  /",
  claude: "⌘  /",
  gemini: "⌘  ⌥  /", // openShortcutsOverlay (darwin)
});

/**
 * Unified pages. Key spec types:
 *   verb     — plugin verb key    { verb, icon, name }
 *   prompt   — plugin key pasting text, NO Enter (user keeps typing)
 *   pageNext — Studio stock page.next (→Skills)
 *   refresh  — plugin refresh
 *   hotkey   — plugin key running a Studio-notation hotkey { hotkey }
 *   text     — plugin key pasting text   { text, enter }
 *   help     — plugin key, hotkey from HELP_HOTKEYS[active tool]
 *   toolCycle — plugin Tool key (cycles the active tool, shows its badge)
 *   widget   — plugin live gauge painted from /board
 *              { widget: inbox|fuel|health|plan-<claude|ag-gemini|ag-claude|codex|grok> }
 * All non-stock keys are plugin actions resolved for the ACTIVE tool.
 */
export const PAGES = Object.freeze([
  {
    // 2026-12-20: agents now run on their own (auto modes) — the deck's job
    // moved from approving to supervising.
    // 2026-12-31: the user wants every AI's subscription quota on ONE screen,
    // one AI per key, in this order: Claude Code, Antigravity (two separate
    // quotas: Gemini models / Claude+GPT models), Codex, Grok Build. The
    // deck is now mostly watched — 3 key presses in 11 days (12-20..12-31) —
    // so the middle row became the quota row; Inbox / Continue / Stop stay
    // on this page, the rest moved to Page 2.
    name: "Watch",
    keys: {
      "0_1": { type: "widget", widget: "plan-claude", icon: "fuel", name: "Claude Code" },
      "1_1": { type: "widget", widget: "plan-ag-gemini", icon: "fuel", name: "AG Gemini" },
      "2_1": { type: "widget", widget: "plan-ag-claude", icon: "fuel", name: "AG Claude/GPT" },
      "3_1": { type: "widget", widget: "plan-codex", icon: "fuel", name: "Codex" },
      "4_1": { type: "widget", widget: "plan-grok", icon: "fuel", name: "Grok Build" },
      "0_2": { type: "widget", widget: "inbox", icon: "inbox", name: "Inbox" },
      "1_2": {
        type: "prompt",
        name: "Continue",
        icon: "continue",
        text: "続きを完了まで進めてください。途中で止まらず、詰まったら状況を報告してください。",
      },
      "2_2": { type: "verb", verb: "stop", icon: "stop", name: "Stop" },
      // 3_2 sits under the hardware small-window strip (clock) — a key icon
      // there is painted over by the widget, so the slot stays reserved.
      "3_2": { type: "background", name: "Background" },
    },
  },
  {
    // One press of the stock "next page" button from Watch.
    name: "Control",
    keys: {
      "0_1": { type: "verb", verb: "diff", icon: "diff", name: "Diff" },
      "1_1": { type: "verb", verb: "new", icon: "new", name: "New" },
      "2_1": { type: "verb", verb: "voice", icon: "voice", name: "Voice" },
      "3_1": { type: "widget", widget: "health", icon: "health", name: "Health" },
      // The quota that runs out first, across every AI.
      "4_1": { type: "widget", widget: "fuel", icon: "fuel", name: "Fuel" },
      "3_2": { type: "background", name: "Background" },
    },
  },
  {
    name: "Skills",
    keys: {
      "0_1": {
        type: "prompt",
        name: "Plan",
        icon: "plan",
        text: "Plan this feature before coding: ",
      },
      "1_1": {
        type: "prompt",
        name: "Implement",
        icon: "implement",
        text: "Implement this: ",
      },
      "2_1": {
        type: "prompt",
        name: "Review",
        icon: "review",
        text: "Review this code: ",
      },
      "3_1": { type: "prompt", name: "Fix", icon: "fix", text: "Fix this bug: " },
      "4_1": {
        type: "prompt",
        name: "Test",
        icon: "test",
        text: "Write tests for: ",
      },
      "0_2": {
        type: "prompt",
        name: "Explain",
        icon: "explain",
        text: "Explain this: ",
      },
      "1_2": {
        type: "prompt",
        name: "Commit",
        icon: "commit",
        text: "Write a commit message for: ",
      },
      "2_2": {
        type: "prompt",
        name: "Summary",
        icon: "summary",
        text: "Summarize the diff: ",
      },
      "3_2": { type: "background", name: "Background" },
    },
  },
  {
    name: "System",
    keys: {
      // Approvals are rare now — Accept / Reject live here, off the main page.
      // (The Tool key went: the left dial switches tools; Settings and Help
      // were the least used keys.)
      "0_1": { type: "verb", verb: "accept", icon: "accept", name: "Accept" },
      "1_1": { type: "verb", verb: "reject", icon: "reject", name: "Reject" },
      "2_1": { type: "verb", verb: "mode", icon: "mode", name: "Mode" },
      "3_1": { type: "refresh", icon: "refresh", name: "Refresh" },
      // Press-to-cycle: the plugin runs open-picker → down → return.
      "4_1": { type: "verb", verb: "cycle_model", icon: "model", name: "Model" },
      "3_2": { type: "background", name: "Background" },
    },
    /** The ONLY tool-specific zone in the whole layout (Page 4 / 0_2..2_2). */
    toolKeys: {
      cursor: {
        "0_2": { type: "hotkey", icon: "composer", name: "Composer", hotkey: "⌘  I" },
        "1_2": { type: "hotkey", icon: "context", name: "Context", hotkey: "⇧  ⌘  L" },
        "2_2": { type: "hotkey", icon: "inline", name: "Inline", hotkey: "⌘  K" },
      },
      codex: {
        "0_2": { type: "text", icon: "plan", name: "Plan", text: "/plan", enter: true },
        "1_2": { type: "text", icon: "fast", name: "Fast", text: "/fast", enter: true },
        "2_2": { type: "hotkey", icon: "quick", name: "Quick", hotkey: "⌘  ⌥  N" },
      },
      claude: {
        "0_2": { type: "hotkey", icon: "browser", name: "Browser", hotkey: "⇧  ⌘  B" },
        "1_2": { type: "hotkey", icon: "sidechat", name: "SideChat", hotkey: "⌘  ;" },
        "2_2": { type: "verb", verb: "cycle_effort", icon: "effort", name: "Effort" },
      },
      // Antigravity — shortcuts from the hub UI's default keybinding table.
      gemini: {
        "0_2": { type: "hotkey", icon: "palette", name: "Palette", hotkey: "⇧  ⌘  P" },
        "1_2": { type: "hotkey", icon: "project", name: "Project", hotkey: "⌘  ;" },
        "2_2": { type: "hotkey", icon: "aux", name: "Aux", hotkey: "⇧  ⌘  B" },
      },
    },
  },
  {
    name: "Commands",
    keys: {
      "0_1": {
        type: "prompt",
        name: "Goal",
        icon: "goal",
        text: "ゴール: 次の状態になるまで自走で完了させてください → ",
      },
      // Continue moved to Page 1 (Watch); Terminal took its place here.
      "1_1": { type: "verb", verb: "terminal", icon: "terminal", name: "Terminal" },
      "2_1": {
        type: "prompt",
        name: "FixAll",
        icon: "fixall",
        text: "残っているエラー・警告・テスト失敗をすべて修正してください。",
      },
      "3_1": {
        type: "prompt",
        name: "TestAll",
        icon: "testall",
        text: "テストを追加・実行し、全部通るまで修正を繰り返してください。",
      },
      "4_1": {
        type: "prompt",
        name: "Ship",
        icon: "ship",
        text: "変更をセルフレビューして、コミットメッセージを付けてコミットまで仕上げてください。",
      },
      "3_2": { type: "background", name: "Background" },
    },
    /** Tool-specific zone (Page 5 / 0_2..2_2) — same isolation as Page 4. */
    toolKeys: {
      cursor: {
        "0_2": { type: "hotkey", icon: "hunknext", name: "NextDiff", hotkey: "⌥  ↓" },
        "1_2": { type: "hotkey", icon: "hunkprev", name: "PrevDiff", hotkey: "⌥  ↑" },
        "2_2": { type: "hotkey", icon: "queue", name: "Queue", hotkey: "⌃  Return" },
      },
      codex: {
        "0_2": { type: "text", icon: "goal", name: "Goal", text: "/goal ", enter: false },
        "1_2": { type: "hotkey", icon: "history", name: "History", hotkey: "⌘  G" },
        "2_2": { type: "hotkey", icon: "panel", name: "Panel", hotkey: "⌘  J" },
      },
      claude: {
        "0_2": { type: "text", icon: "compact", name: "Compact", text: "/compact", enter: true },
        "1_2": { type: "hotkey", icon: "session", name: "Session", hotkey: "⌃  Tab" },
        "2_2": { type: "hotkey", icon: "pickel", name: "PickEl", hotkey: "⇧  ⌘  S" },
      },
      gemini: {
        "0_2": { type: "hotkey", icon: "chats", name: "Chats", hotkey: "⌘  K" },
        "1_2": { type: "hotkey", icon: "prevturn", name: "PrevTurn", hotkey: "⌘  ⌥  [" },
        "2_2": { type: "hotkey", icon: "nextturn", name: "NextTurn", hotkey: "⌘  ⌥  ]" },
      },
    },
  },
]);

/**
 * Dials — wired as STOCK hotkey actions with knob_* params.
 * Verified on-device: Ulanzi Studio never delivers Encoder events to
 * third-party plugin actions, and allows ONE hotkey per knob gesture. So the
 * tool-dependent dials send unused Hyper (⌃⌥⇧⌘) combos; the dial-hotkeys
 * resident (scripts/dial-hotkeys, Carbon global hotkeys — no Accessibility
 * permission) forwards them to the bridge, and the plugin runs the right
 * keystroke for the ACTIVE tool (verbs.js: tool_press / session_*).
 */
const HYPER = "⌃  ⌥  ⇧  ⌘";
export const DIAL_HOTKEYS = Object.freeze({
  toolPrev: `${HYPER}  J`,
  toolNext: `${HYPER}  L`,
  toolPress: `${HYPER}  K`,
  sessionPrev: `${HYPER}  U`,
  sessionNext: `${HYPER}  O`,
  sessionPress: `${HYPER}  I`,
});

export const ENCODERS = Object.freeze({
  // Left dial: rotate = switch tool (Claude Code → Codex → Cursor → Gemini),
  // press = the tool's picker (effort / command menu / model).
  "2_3": {
    name: "Tool",
    rotL: DIAL_HOTKEYS.toolPrev,
    rotR: DIAL_HOTKEYS.toolNext,
    press: DIAL_HOTKEYS.toolPress,
  },
  // Middle dial: rotate = previous / next session, press = mode / history.
  "3_3": {
    name: "Session",
    rotL: DIAL_HOTKEYS.sessionPrev,
    rotR: DIAL_HOTKEYS.sessionNext,
    press: DIAL_HOTKEYS.sessionPress,
  },
  // Menu jog dial — identical for every tool, so it stays a direct stock
  // hotkey (zero latency): rotate = ↑/↓ through an open picker, press = Return.
  "4_3": { name: "Select", rotL: "↑", rotR: "↓", press: "Return" },
});

export function encoderAction(key) {
  const t = ENCODERS[key];
  if (!t) throw new Error(`encoderAction: no spec for "${key}"`);
  return {
    Action: "com.ulanzi.ulanzideck.system.hotkey",
    ActionID: randomUUID(),
    ActionParam: {
      Action: "com.ulanzi.ulanzideck.system.hotkey",
      knob_hold_left: {},
      knob_hold_right: {},
      knob_press: t.press ? { Hotkey: t.press } : {},
      knob_rotate_left: t.rotL ? { Hotkey: t.rotL } : {},
      knob_rotate_right: t.rotR ? { Hotkey: t.rotR } : {},
    },
    LinkedTitle: false,
    Name: t.name,
    Plugin: { Name: "系统", UUID: "com.ulanzi.deck.system", Version: "1.0" },
    State: 0,
    ViewParam: viewNoTitle(),
  };
}

/** All icon ids the layout needs (used to sanity-check the theme dirs). */
export function requiredIconIds() {
  const ids = new Set();
  for (const page of PAGES) {
    for (const spec of Object.values(page.keys)) {
      if (spec.icon) ids.add(spec.icon);
    }
    for (const zone of Object.values(page.toolKeys || {})) {
      for (const spec of Object.values(zone)) {
        if (spec.icon) ids.add(spec.icon);
      }
    }
  }
  return [...ids].sort();
}

/**
 * Keys of one page for the single deck profile: common keys as-is, every
 * tool-zone key folded into ONE `zone` spec carrying all four variants.
 */
export function resolveDeckKeys(pageIndex) {
  const page = PAGES[pageIndex];
  if (!page) throw new Error(`resolveDeckKeys: no page at index ${pageIndex}`);
  const out = { ...page.keys };
  const zones = page.toolKeys || {};
  const zoneKeys = new Set(Object.values(zones).flatMap((z) => Object.keys(z)));
  for (const key of zoneKeys) {
    const perTool = {};
    for (const tool of TOOL_RING) {
      const spec = zones[tool]?.[key];
      if (!spec) throw new Error(`resolveDeckKeys: ${tool} has no zone key ${key}`);
      perTool[tool] = spec;
    }
    out[key] = {
      type: "zone",
      name: perTool.claude.name,
      icon: perTool.claude.icon,
      perTool,
    };
  }
  return out;
}

/** ActionParam (what the plugin runs) for one non-zone key spec. */
export function keyParam(spec) {
  switch (spec.type) {
    case "verb":
      return { verb: spec.verb, icon: spec.icon, name: spec.name };
    case "hotkey":
      return { kind: "hotkey", hotkey: spec.hotkey, icon: spec.icon, name: spec.name };
    case "prompt":
      // NO Enter — the user keeps typing after the prompt.
      return { kind: "text", text: spec.text, enter: false, icon: spec.icon, name: spec.name };
    case "text":
      return {
        kind: "text",
        text: spec.text,
        enter: Boolean(spec.enter),
        icon: spec.icon,
        name: spec.name,
      };
    case "help":
      return {
        icon: spec.icon,
        name: spec.name,
        perTool: Object.fromEntries(
          TOOL_RING.map((t) => [
            t,
            { kind: "hotkey", hotkey: HELP_HOTKEYS[t], icon: spec.icon, name: spec.name },
          ]),
        ),
      };
    case "zone":
      return {
        icon: spec.icon,
        name: spec.name,
        perTool: Object.fromEntries(
          TOOL_RING.map((t) => [t, keyParam(spec.perTool[t])]),
        ),
      };
    case "widget":
      return { widget: spec.widget, icon: spec.icon, name: spec.name };
    default:
      throw new Error(`keyParam: no plugin param for type "${spec.type}"`);
  }
}

// ---------------------------------------------------------------------------
// Action factories — shared so wire-deck and build-presets emit identical JSON.
// ---------------------------------------------------------------------------

/** Icon carries the English label — keep the Studio title empty. */
export function viewNoTitle(iconAbs = "", iconRel = "") {
  return [{ Icon: iconAbs || "", IconRel: iconRel || "", Text: "" }];
}

export function vibePluginAction(actionUuid, name, actionParam, icon = {}) {
  return {
    Action: actionUuid,
    ActionID: randomUUID(),
    ActionParam: actionParam,
    LinkedTitle: false,
    Name: name,
    Plugin: { ...VIBE_PLUGIN },
    State: 0,
    ViewParam: viewNoTitle(icon.abs, icon.rel),
  };
}

/** Lane tile — no tool in the param: lanes always show the ACTIVE tool. */
export function agentAction(slot) {
  return vibePluginAction(ACTIONS.agent, `Agent ${slot}`, { slot });
}


export function stockPageAction(uuid, name, icon = {}) {
  return {
    Action: uuid,
    ActionID: randomUUID(),
    ActionParam: {},
    LinkedTitle: false,
    Name: name,
    Plugin: { Name: "ページ", UUID: "com.ulanzi.deck.page", Version: "1.0" },
    State: 0,
    ViewParam: [
      {
        Icon: icon.abs || "",
        IconEx: icon.rel || "",
        IconRel: icon.rel || "",
        Text: "",
      },
    ],
  };
}

/** Reserves the slot under the hardware small-window strip (clock widget). */
export function backgroundAction() {
  return {
    Action: "com.ulanzi.ulanzideck.smallwindow.window",
    ActionID: randomUUID(),
    ActionParam: { SmallViewMode: 1 },
    LinkedTitle: false,
    Name: "Background",
    Plugin: {},
    State: 0,
    ViewParam: viewNoTitle(),
  };
}

/**
 * Build the keypad action for one key spec of the single deck profile.
 * Every control key is a vibe plugin action (the plugin resolves it for the
 * active tool); only background and page navigation stay stock.
 */
export function buildKeyAction(spec, icon = {}) {
  switch (spec.type) {
    case "background":
      return backgroundAction();
    case "pageNext":
      return stockPageAction("com.ulanzi.ulanzideck.page.next", spec.name, icon);
    case "toolCycle":
      // Press → bridge cycles the active tool; the key shows the tool badge.
      return vibePluginAction(
        ACTIONS.dialTool,
        spec.name,
        { mode: "cycle", icon: "badge", name: spec.name },
        icon,
      );
    case "refresh":
      return vibePluginAction(ACTIONS.refresh, spec.name, { icon: spec.icon }, icon);
    case "verb":
    case "hotkey":
    case "prompt":
    case "text":
    case "help":
    case "zone":
    case "widget":
      return vibePluginAction(ACTIONS.verb, spec.name, keyParam(spec), icon);
    default:
      throw new Error(`buildKeyAction: unknown key spec type "${spec.type}"`);
  }
}
