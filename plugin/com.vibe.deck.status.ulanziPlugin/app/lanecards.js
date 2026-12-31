/**
 * Vibe Deck — pure helpers for the Phase B dynamic lane cards.
 *
 * No I/O, no timers, no globals — fully unit-testable (tests/lanecards.test.mjs).
 * The renderer process management lives in plugin.js; everything decidable
 * from plain data (content keys, format detection, statelist items) lives here.
 */
"use strict";

const verbs = require("./verbs.js");

/** States the lane renderer knows how to draw. Anything else → Phase A frames. */
const RENDERABLE_STATES = new Set([
  "idle",
  "thinking",
  "done",
  "done_old",
  "needs_input",
  "error",
  "empty",
  "offline",
]);

/** How long the done-pop GIF stays before settling to the static card. */
const POP_WINDOW_MS = 8000;

/** done がこの時間を超えたら「未確認の完了」= done_old（深緑）表示。 */
const DONE_OLD_AFTER_MS = 90_000;

/** thinking がこの時間続いたら長考アラート（呼吸を速く・明暗差強く）。 */
const URGENT_THINKING_MS = 15 * 60_000;

/** bridge fetch がこの回数連続で失敗したら全レーン OFFLINE 表示。 */
const OFFLINE_AFTER_FAILURES = 3;

/** Unit separator — cannot appear in titles/details, so keys never collide. */
const KEY_SEP = "";

function isRenderableState(state) {
  return typeof state === "string" && RENDERABLE_STATES.has(state);
}

/** Minutes spent in the current state; bad clocks / missing data → 0. */
function elapsedMinutes(nowMs, sinceMs) {
  if (!Number.isFinite(nowMs) || !Number.isFinite(sinceMs)) return 0;
  const delta = nowMs - sinceMs;
  if (delta <= 0) return 0;
  return Math.floor(delta / 60000);
}

/**
 * 機能1a — 表示上の論理状態を決める純関数。
 * done レーンだけが変換対象:
 *   - レーン押下（ackAt）が updatedAt 以降なら既読 → "idle"
 *   - 未読のまま DONE_OLD_AFTER_MS を超えたら → "done_old"（深緑）
 *   - それ以外は "done" のまま
 * done 以外の state はそのまま返す（ack は他状態に影響しない）。
 *
 * @param {{state: string, updatedAt?: number, ackAt?: number, nowMs: number}} p
 * @returns {string}
 */
function effectiveLaneState({ state, updatedAt, ackAt, nowMs }) {
  if (state !== "done") return state;
  const updated = Number.isFinite(updatedAt) ? updatedAt : null;
  if (updated !== null && Number.isFinite(ackAt) && updated <= ackAt) {
    return "idle"; // 押下時点より古い完了 = 既読
  }
  if (updated !== null && Number.isFinite(nowMs)) {
    const age = nowMs - updated;
    if (age > DONE_OLD_AFTER_MS) return "done_old";
  }
  return "done";
}

/**
 * 機能1b — 長考アラート判定の純関数。thinking が URGENT_THINKING_MS 以上
 * 続いたら true。時計異常・欠損は false（安全側）。
 */
function isUrgentThinking(state, nowMs, sinceMs) {
  if (state !== "thinking") return false;
  if (!Number.isFinite(nowMs) || !Number.isFinite(sinceMs)) return false;
  const elapsed = nowMs - sinceMs;
  return elapsed >= URGENT_THINKING_MS;
}

/**
 * 機能1c — OFFLINE 判定の純関数。連続失敗回数が閾値以上なら true。
 * 非数・負数は 0 扱い（安全側 = オンライン表示のまま）。
 */
function isBridgeOffline(consecutiveFailures) {
  const n = Number.isFinite(consecutiveFailures) ? consecutiveFailures : 0;
  return n >= OFFLINE_AFTER_FAILURES;
}

/** `open` に渡してよい URL: cursor:// のみ（空白・制御文字なし）。 */
function isAllowedOpenUrl(url) {
  return (
    typeof url === "string" &&
    url.length <= 2048 &&
    /^cursor:\/\/[^\s\u0000-\u001f\u007f]+$/i.test(url)
  );
}

/**
 * 機能2 — レーン押下時の focusAction を最新スナップショットから解決する純関数。
 * 検証済みの action だけ返し、不正・欠損は null（呼び出し側が従来の
 * アプリ前面化へフォールバック）。
 *
 * @param {Array<object>|null|undefined} agents 最新 /status の agents
 * @param {number} slot 押されたレーンの slot (1..)
 * @returns {{kind: "open_url"|"activate_app", payload: string} | null}
 */
function resolveFocusAction(agents, slot) {
  if (!Array.isArray(agents)) return null;
  const agent = agents.find((a) => a && Number(a.slot) === Number(slot));
  const focus = agent && agent.focusAction;
  if (!focus || typeof focus !== "object") return null;
  const payload = typeof focus.payload === "string" ? focus.payload : "";
  if (!payload) return null;
  if (focus.kind === "open_url") {
    // `open <arg>` に渡すため、cursor:// ディープリンクだけ許可。
    if (!isAllowedOpenUrl(payload)) return null;
    return { kind: "open_url", payload };
  }
  if (focus.kind === "activate_app") {
    // osascript に埋め込むため、4ツールのアプリ名の完全一致だけ許可。
    if (!verbs.isAllowedApp(payload)) return null;
    return { kind: "activate_app", payload };
  }
  return null; // shortcut 等はレーン押下では扱わない
}

/** Should the done card use the pop GIF? Only briefly after entering done. */
function wantsPop(state, nowMs, doneAtMs) {
  if (state !== "done") return false;
  if (!Number.isFinite(nowMs) || !Number.isFinite(doneAtMs)) return false;
  const elapsed = nowMs - doneAtMs;
  return elapsed >= 0 && elapsed < POP_WINDOW_MS;
}

/**
 * Content key for the diff: re-render only when it changes.
 * Fields per plan.md Phase B: tool | slot | state | title | elapsed-min | detail
 * (+ pop, because pop expiry must trigger the static re-render;
 *  + urgent, so the 15-min alert re-renders exactly once when it flips).
 */
function buildContentKey({
  tool,
  slot,
  state,
  title,
  elapsedMin,
  detail,
  pop,
  urgent,
  dim,
}) {
  return [
    String(tool || ""),
    String(slot ?? ""),
    String(state || ""),
    String(title || ""),
    String(elapsedMin ?? 0),
    String(detail || ""),
    pop ? "pop" : "",
    urgent ? "urgent" : "",
    dim ? "dim" : "",
  ].join(KEY_SEP);
}

/**
 * Detect the image format of a renderer reply from its base64 prefix.
 * "R0lGOD" = GIF87a/89a, "iVBORw" = PNG. Anything else → null (reject).
 */
function detectImageFormat(b64) {
  if (typeof b64 !== "string") return null;
  if (b64.startsWith("R0lGOD")) return "gif";
  if (b64.startsWith("iVBORw")) return "png";
  return null;
}

/**
 * Parse one stdout line from the renderer.
 * @returns {{ok: true, format: "png"|"gif", data: string} | {ok: false, error: string}}
 */
function parseRendererLine(line) {
  const text = typeof line === "string" ? line.trim() : "";
  if (!text) return { ok: false, error: "empty renderer reply" };
  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text);
      return { ok: false, error: String(obj?.error || "renderer error") };
    } catch {
      return { ok: false, error: "unparseable renderer reply" };
    }
  }
  const format = detectImageFormat(text);
  if (!format) return { ok: false, error: "unknown image format" };
  return { ok: true, format, data: text };
}

/**
 * Build the statelist element for a dynamic card (plan.md Phase B wire format):
 *   PNG: { ..., type: 1, data: <b64>, textData: "", showtext: false }
 *   GIF: { ..., type: 3, gifdata: <b64> }
 */
function buildCardItem(meta, format, b64) {
  const base = {
    actionid: meta.actionid,
    key: meta.key,
    uuid: meta.uuid,
    controller: meta.controller || "Keypad",
    device: meta.device || "D200X",
    textData: "",
    showtext: false,
  };
  if (format === "gif") return { ...base, type: 3, gifdata: b64 };
  return { ...base, type: 1, data: b64 };
}

const CARD_TOOLS = new Set(["claude", "codex", "cursor", "gemini"]);

/** Build the renderer request payload for a lane. */
function buildRenderRequest({ state, title, elapsedMin, detail, pop, urgent, tool, dim }) {
  const req = {
    state: String(state || ""),
    title: String(title || ""),
    elapsed: Number.isFinite(elapsedMin) ? elapsedMin : 0,
    detail: String(detail || ""),
    frames: pop ? "pop" : "",
    urgent: urgent === true,
  };
  if (CARD_TOOLS.has(tool)) req.tool = tool; // mixed board: tool name tag
  if (dim === true) req.dim = true; // night mode
  return req;
}

function count(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

const PLAN_TOOL_ORDER = ["claude", "codex", "gemini"];
const PLAN_LABEL = { claude: "Claude", codex: "Codex", gemini: "Gemini" };
/** Below this % left, the plan counts as "nearly empty" (red, lit at night). */
const PLAN_LOW = 15;
const GROUP_SHORT = { Claude: "全体", Gemini: "Gemini", "Claude·GPT": "Cl/GPT" };

function rowsNeeded(groups) {
  return groups.reduce((n, g) => n + (Array.isArray(g && g.windows) ? g.windows.length : 0), 0);
}

function pct(v) {
  if (v === null || v === undefined || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
}

function str(v, max = 24) {
  return typeof v === "string" ? v.slice(0, max) : "";
}

/**
 * Fuel key data from board.plan. Pure.
 *   summary: { mode:"summary", cols:[{ tool, label, h5, week, big, short, over, stale }] }
 *     h5 / week = { rem, pace? } or null; big = % left of the window that runs
 *     out first; short = when that window refills ("45分" / "4日").
 *   detail : { mode:"detail", tool, label, rows:[{ label, rem, reset, short, pace, over, runsOut }] }
 */
function planWidgetData(plan, detailTool) {
  const tools = plan && Array.isArray(plan.tools) ? plan.tools : [];
  const byTool = new Map(tools.filter((t) => t && PLAN_LABEL[t.tool]).map((t) => [t.tool, t]));
  if (detailTool && byTool.has(detailTool)) {
    const t = byTool.get(detailTool);
    const groups = Array.isArray(t.groups) ? t.groups : [];
    const rows = [];
    for (const g of groups) {
      for (const w of Array.isArray(g && g.windows) ? g.windows : []) {
        const win = w && w.kind === "5h" ? "5時間" : "週";
        const short = w && w.kind === "5h" ? "5h" : "週";
        // Several groups (Claude: all models + Fable; Antigravity: Gemini +
        // Claude/GPT) → prefix a short group name.
        const gname = GROUP_SHORT[str(g && g.label, 16)] || str(g && g.label, 8);
        rows.push({
          label: groups.length > 1 ? `${gname} ${groups.length > 2 || rowsNeeded(groups) > 2 ? short : win}` : win,
          rem: pct(w && w.remaining) ?? 0,
          reset: str(w && w.resetLabel),
          short: str(w && w.resetShort, 8),
          pace: pct(w && w.pace),
          over: Boolean(w && w.overPace),
          runsOut: str(w && w.runsOutLabel),
        });
      }
    }
    return { mode: "detail", tool: detailTool, label: PLAN_LABEL[detailTool], rows: rows.slice(0, 4) };
  }
  const cols = PLAN_TOOL_ORDER.filter((tool) => byTool.has(tool)).map((tool) => {
    const t = byTool.get(tool);
    const groups = Array.isArray(t.groups) ? t.groups : [];
    const g = groups[Math.max(0, Math.min(groups.length - 1, Number(t.primary) || 0))] || { windows: [] };
    const ws = Array.isArray(g.windows) ? g.windows : [];
    const h5 = ws.find((w) => w && w.kind === "5h");
    const wk = ws.find((w) => w && w.kind === "week");
    const b = t.binding && typeof t.binding === "object" ? t.binding : null;
    return {
      tool,
      label: PLAN_LABEL[tool],
      h5: h5 ? { rem: pct(h5.remaining) ?? 0 } : null,
      week: wk ? { rem: pct(wk.remaining) ?? 0, pace: pct(wk.pace) } : null,
      big: b ? pct(b.remaining) : null,
      short: b ? str(b.resetShort, 8) : "",
      over: Boolean(wk && wk.overPace),
      stale: Boolean(t.stale),
    };
  });
  return { mode: "summary", cols };
}

/** Fuel key press cycles: summary → Claude → Codex → Gemini → summary. */
function nextFuelDetail(current, plan) {
  const have = PLAN_TOOL_ORDER.filter(
    (t) => plan && Array.isArray(plan.tools) && plan.tools.some((x) => x && x.tool === t),
  );
  if (!have.length) return null;
  const i = current ? have.indexOf(current) : -1;
  return i + 1 < have.length ? have[i + 1] : null;
}

/**
 * What a live gauge key shows, from one /board payload. Pure.
 *   → { data, dim? }  render it (dim at night)
 *   → { off: true }   key dark (night, nothing to report)
 *   → null            unknown widget / no board yet
 * Night rule: a gauge stays lit (dimmed) only when it is reporting a problem.
 */
function widgetView(widget, board, night, opts) {
  if (!board || typeof board !== "object") return null;
  if (widget === "inbox") {
    const ib = board.inbox || {};
    const needs = count(ib.needsInput);
    const err = count(ib.error);
    const done = count(ib.done);
    const next = ib.next && typeof ib.next === "object" ? ib.next : null;
    const data = {
      count: count(ib.count),
      severity: needs ? "needs_input" : err ? "error" : done ? "done" : "",
      tool: next && CARD_TOOLS.has(next.tool) ? next.tool : "",
      title: next && typeof next.title === "string" ? next.title : "",
    };
    if (night) return needs + err > 0 ? { data, dim: true } : { off: true };
    return { data };
  }
  if (widget === "fuel") {
    const view = planWidgetData(board.plan, opts && opts.fuelDetail);
    if (night) {
      // At night the gauge only speaks up when a plan is nearly empty.
      const low = view.cols ? view.cols.some((c) => c.big !== null && c.big < PLAN_LOW) : false;
      return low ? { data: view, dim: true } : { off: true };
    }
    return { data: view };
  }
  if (widget === "health") {
    const h = board.health;
    const data =
      h && typeof h === "object"
        ? {
            known: true,
            total: count(h.total),
            failing: (Array.isArray(h.failing) ? h.failing : []).slice(0, 3).map((x) => ({
              name: String((x && x.name) || ""),
              reason: String((x && x.reason) || ""),
            })),
          }
        : { known: false };
    if (night) return data.failing && data.failing.length ? { data, dim: true } : { off: true };
    return { data };
  }
  return null;
}

module.exports = {
  RENDERABLE_STATES,
  POP_WINDOW_MS,
  DONE_OLD_AFTER_MS,
  URGENT_THINKING_MS,
  OFFLINE_AFTER_FAILURES,
  isRenderableState,
  effectiveLaneState,
  isUrgentThinking,
  isBridgeOffline,
  resolveFocusAction,
  isAllowedOpenUrl,
  elapsedMinutes,
  wantsPop,
  buildContentKey,
  detectImageFormat,
  parseRendererLine,
  buildCardItem,
  buildRenderRequest,
  widgetView,
  planWidgetData,
  nextFuelDetail,
  PLAN_LOW,
};
