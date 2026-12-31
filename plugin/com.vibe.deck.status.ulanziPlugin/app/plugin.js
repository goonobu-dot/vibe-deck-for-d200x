/**
 * Vibe Deck Status — Ulanzi Studio JavaScript plugin
 * Handshake/protocol aligned with official Ulanzi Discord plugin.
 */
const fs = require("fs");
const http = require("http");
const path = require("path");
const { spawn, execFile } = require("child_process");
const WebSocket = require("ws");
const verbs = require("./verbs.js");
const frames = require("./frames.js");
const lanecards = require("./lanecards.js");

const PLUGIN_UUID = "com.vibe.deck.status";
const BRIDGE = process.env.VIBE_DECK_BRIDGE || "http://127.0.0.1:17823";
const LOG = `${process.env.HOME}/Library/Logs/vibe-deck-plugin.log`;
/** Theme icon folders: deployed copy (wire-deck copies assets/themes) then repo. */
const THEME_DIRS = [
  process.env.VIBE_DECK_THEMES,
  path.join(__dirname, "..", "themes"),
  path.join(__dirname, "..", "..", "..", "assets", "themes"),
].filter(Boolean);
const PAINT_MS = 150;
/** Long-poll ceiling on the bridge side; the client allows a little more. */
const DECK_WAIT_MS = 25000;
/** On a dial tool switch the control keys show the tool badge this long. */
const SPLASH_MS = 900;
/** 144x144 black PNG — night mode turns keys off with it. */
const BLANK_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAJAAAACQCAIAAABoJHXvAAAAU0lEQVR42u3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHgy85AAAUbxcDwAAAAASUVORK5CYII=";
/** States that still light up at night (dimmed) — everything else goes dark. */
const NIGHT_VISIBLE = new Set(["needs_input", "error"]);

// Frame arithmetic lives in frames.js (single source of truth, unit-tested).
const STATE_INDEX = frames.STATE_INDEX;

const STATE_LABEL = {
  idle: "白",
  thinking: "青",
  done: "緑",
  done_old: "深緑",
  needs_input: "橙",
  error: "赤",
  empty: "灰",
  offline: "濃灰",
};

// --- Logging ---------------------------------------------------------------
// Size-capped: when the file passes LOG_MAX_BYTES it is moved to <log>.1
// (replacing the previous one). Hot paths (the paint loop) must only log on
// real state changes — see logChanged().
const LOG_MAX_BYTES = 5 * 1024 * 1024;
let logBytes = 0;
try {
  logBytes = fs.statSync(LOG).size;
} catch {
  logBytes = 0;
}

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args
    .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
    .join(" ")}\n`;
  try {
    if (logBytes + line.length > LOG_MAX_BYTES) {
      try {
        fs.renameSync(LOG, `${LOG}.1`);
      } catch {
        // ignore — keep appending
      }
      logBytes = 0;
    }
    fs.appendFileSync(LOG, line);
    logBytes += line.length;
  } catch {
    // ignore
  }
}

/** Last text logged per channel — logChanged writes only when it differs. */
const lastLogged = new Map();
function logChanged(channel, text) {
  if (lastLogged.get(channel) === text) return;
  lastLogged.set(channel, text);
  log(channel, text);
}

/** Write a file via temp + rename so Studio never reads a half-written file. */
function writeFileAtomic(file, data) {
  const tmp = `${file}.vibe-tmp-${process.pid}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

class UlanziClient {
  constructor(uuid) {
    this.uuid = uuid;
    this.ws = null;
    this.handlers = new Map();
  }

  on(evt, fn) {
    if (!this.handlers.has(evt)) this.handlers.set(evt, new Set());
    this.handlers.get(evt).add(fn);
  }

  emit(evt, payload) {
    for (const fn of this.handlers.get(evt) || []) {
      try {
        fn(payload);
      } catch (err) {
        log("handler error", String(err));
      }
    }
  }

  connect(host, port) {
    const url = `ws://${host}:${port}`;
    log("connecting", url);
    this.ws = new WebSocket(url);
    this.ws.on("open", () => {
      this.ws.send(
        JSON.stringify({ uuid: this.uuid, cmd: "connected", code: 0 }),
      );
      log("sent connected handshake");
      this.emit("open");
    });
    this.ws.on("message", (data) => {
      let msg;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      const cmd = msg.cmd || msg.event || msg.type;
      if (cmd && cmd !== "state") log("message", msg);
      if (cmd) this.emit(cmd, msg);
      if (msg.uuid && cmd) this.emit(`${msg.uuid}.${cmd}`, msg);
    });
    this.ws.on("close", () => {
      // Studio is gone. Exit instead of lingering: an orphaned instance keeps
      // long-polling the bridge and would run dial events a second time.
      log("ws close — exiting");
      setTimeout(() => process.exit(0), 500);
    });
    this.ws.on("error", (err) => log("ws error", String(err)));
  }

  send(uuid, cmd, extra = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ uuid, cmd, ...extra }));
  }

  setState(statelist) {
    this.send(this.uuid, "state", { param: { statelist } });
  }
}

/** Header the bridge requires on every state-changing request. */
const GUARD_HEADERS = { "X-Vibe-Deck": "1" };

function requestJson(url, method = "GET", timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: GUARD_HEADERS }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("timeout"));
    });
    req.end();
  });
}

function fetchJson(url) {
  return requestJson(url, "GET");
}

/** Only the four tool apps may ever be activated (no bridge-supplied names). */
function activateApp(name) {
  if (process.env.VIBE_DECK_NO_FOCUS === "1") {
    log("activateApp: skipped (VIBE_DECK_NO_FOCUS)", String(name).slice(0, 40));
    return;
  }
  if (!verbs.isAllowedApp(name)) {
    log("activateApp: refused app not in allowlist", String(name).slice(0, 40));
    return;
  }
  spawn("osascript", ["-e", `tell application "${name}" to activate`], {
    stdio: "ignore",
    detached: true,
  }).unref();
}

/** Fire-and-forget `open <url>` — cursor:// deep links ONLY. Never throws. */
function openUrl(url) {
  if (process.env.VIBE_DECK_NO_FOCUS === "1") {
    log("openUrl: skipped (VIBE_DECK_NO_FOCUS)");
    return;
  }
  if (!lanecards.isAllowedOpenUrl(url)) {
    log("openUrl: refused url (only cursor:// allowed)", String(url).slice(0, 40));
    return;
  }
  try {
    const child = spawn("open", [url], { stdio: "ignore", detached: true });
    child.on("error", (err) => log("open url spawn error", String(err)));
    child.unref();
  } catch (err) {
    log("open url threw", String(err));
  }
}

const OSA_TIMEOUT_MS = 4000;

/**
 * Run an osascript source string and resolve its stdout (trimmed).
 * Rejects on non-zero exit / timeout; callers must catch and log.
 */
function runOsascript(script) {
  return new Promise((resolve, reject) => {
    execFile(
      "osascript",
      ["-e", script],
      { timeout: OSA_TIMEOUT_MS },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`osascript failed: ${err.message} ${String(stderr).trim()}`));
          return;
        }
        resolve(String(stdout).trim());
      },
    );
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Active tool — ONE profile drives all four tools.
// Studio has no profile-switch API (the old path relaunched Studio: ~10 s of
// dead deck per tick). The bridge now owns the active tool; this plugin
// long-polls /deck/wait and re-targets every key in place, so a dial tick
// switches the whole deck in well under a second.
// ---------------------------------------------------------------------------

let activeTool = "claude";
let deckSeq = 0;
let splashToken = 0;
/** Night mode (from /board): only what needs the operator stays lit, dimmed. */
let nightOn = false;
/** Touch-to-wake: any press at night lights the whole deck for this long. */
const NIGHT_WAKE_MS = 60_000;
let nightWakeUntil = 0;
/** Latest /board payload — lanes, inbox, plan, health, night. */
let board = null;
/** Fuel key detail page ("claude" / "codex" / "gemini") and when it falls back. */
const FUEL_DETAIL_MS = 10_000;
let fuelDetail = null;
let fuelDetailUntil = 0;

/** base64 of a theme icon, cached per tool/id. "" when missing. */
const iconCache = new Map();
function themeIconB64(tool, id) {
  if (!id) return "";
  const k = `${tool}/${id}`;
  if (iconCache.has(k)) return iconCache.get(k);
  let data = "";
  for (const dir of THEME_DIRS) {
    try {
      data = fs.readFileSync(path.join(dir, tool, `${id}.png`)).toString("base64");
      break;
    } catch {
      // try the next folder
    }
  }
  if (!data) logChanged(`theme icon missing ${k}`, THEME_DIRS.join(" | "));
  iconCache.set(k, data);
  return data;
}

/**
 * Paint a control key (verb / zone key / Tool key) with the active tool's
 * icon. Live gauges (widgets) are painted by paintWidgets instead; at night
 * every control key is off.
 */
function paintKeyIcon(meta) {
  if (meta.kind === "widget") {
    lastWidgetKey.delete(meta.actionid); // force a redraw on the next paint
    return;
  }
  if (nightOn) {
    client.setState([lanecards.buildCardItem(meta, "png", BLANK_PNG)]);
    return;
  }
  const id = meta.kind === "tool" ? "badge" : verbs.iconForKey(meta.param, activeTool);
  const data = themeIconB64(activeTool, id);
  if (!data) return;
  client.setState([lanecards.buildCardItem(meta, "png", data)]);
}

function controlKeys() {
  return [...verbKeys.values()].filter((m) => m.kind !== "widget");
}

/**
 * Dial switch feedback: the control keys show the new tool's badge for
 * SPLASH_MS, then its icons. Lanes are untouched — they show every tool.
 */
function paintSplash() {
  const data = themeIconB64(activeTool, "badge");
  if (!data) return false;
  const items = controlKeys().map((meta) => lanecards.buildCardItem(meta, "png", data));
  if (items.length) client.setState(items);
  return items.length > 0;
}

function repaintControls() {
  for (const meta of verbKeys.values()) paintKeyIcon(meta);
}

/**
 * `quiet`: the operator picked a session (lane / Inbox press) and the
 * controls simply follow it — no splash, just the new tool's icons.
 */
function applyTool(tool, why, quiet = false) {
  if (!verbs.isValidTool(tool) || tool === activeTool) return;
  const prev = activeTool;
  activeTool = tool;
  for (const meta of verbKeys.values()) meta.tool = tool;
  armedSent.clear();
  const token = ++splashToken;
  if (!quiet && !nightOn && paintSplash()) {
    setTimeout(() => {
      if (token === splashToken) repaintControls();
    }, SPLASH_MS);
  } else {
    repaintControls();
  }
  log("tool switch", prev, "->", tool, why || "", quiet ? "(quiet)" : "");
}

/** Serialized dial gestures (bounded: a fast spin never piles up). */
const DIAL_QUEUE_MAX = 6;
let dialQueue = [];
let dialRunning = false;

function enqueueDial(action) {
  if (!verbs.DIAL_VERBS.includes(action)) {
    log("dial: unknown action ignored", action);
    return;
  }
  if (dialQueue.length >= DIAL_QUEUE_MAX) {
    log("dial: queue full, dropping", action);
    return;
  }
  dialQueue.push(action);
  if (!dialRunning) drainDials().catch((e) => log("dial drain error", String(e)));
}

async function drainDials() {
  dialRunning = true;
  try {
    while (dialQueue.length) {
      const action = dialQueue.shift();
      // Wait (briefly) for a key verb that is still being delivered.
      for (let i = 0; i < 60 && verbInFlight; i++) await sleep(30);
      await handleVerbAction(action, activeTool, null);
    }
  } finally {
    dialRunning = false;
  }
}

function handleDeckEvent(ev) {
  if (!ev || typeof ev !== "object") return;
  if (ev.type === "tool") applyTool(ev.tool, "(bridge)", ev.quiet === true);
  else if (ev.type === "dial") enqueueDial(String(ev.action || ""));
}

/** Long-poll loop: tool changes and dial gestures arrive within milliseconds. */
async function deckLoop() {
  for (;;) {
    try {
      if (!deckSeq) {
        const snap = await requestJson(`${BRIDGE}/deck`);
        deckSeq = Number(snap.seq) || 0;
        applyTool(snap.tool, "(sync)");
      }
      const data = await requestJson(
        `${BRIDGE}/deck/wait?after=${deckSeq}&timeout=${DECK_WAIT_MS}`,
        "GET",
        DECK_WAIT_MS + 5000,
      );
      const events = Array.isArray(data.events) ? data.events : [];
      for (const ev of events) handleDeckEvent(ev);
      const seq = Number(data.seq) || 0;
      // A bridge restart resets seq — resync to its cursor instead of stalling.
      deckSeq = seq;
      applyTool(data.tool, "(sync)");
    } catch (err) {
      logChanged("deck poll", `failed: ${String(err)}`);
      deckSeq = 0;
      await sleep(1000);
      continue;
    }
    lastLogged.delete("deck poll");
  }
}

const client = new UlanziClient(PLUGIN_UUID);
/** @type {Map<string, any>} */
const keys = new Map();
/** Last painted frame index per agent key (差分送信の基準). @type {Map<string, number>} */
const lastKeyState = new Map();
// Per-SESSION bookkeeping is keyed by sessionKey(tool, agent.id) — never by the
// physical key (actionid): lanes get re-assigned when sessions are promoted,
// and elapsed time / long-thinking alert / read-receipt must follow the session.
/** Last logical bridge state per session ("thinking" 等). @type {Map<string, string>} */
const lastLogicalState = new Map();
/** Time (ms) each session transitioned INTO done — drives the pop frame. @type {Map<string, number>} */
const doneAt = new Map();
/** Time (ms) each session entered its CURRENT logical state (経過時間表示用). @type {Map<string, number>} */
const stateSince = new Map();
/** Last dynamic-card content key per agent key (差分レンダの基準). @type {Map<string, string>} */
const lastCardKey = new Map();
/** Agent keys currently showing a dynamic card (フォールバック時の強制再描画対象). @type {Set<string>} */
const cardActive = new Set();
/** Registered verb keys (guard-blocked flash targets). @type {Map<string, any>} */
const verbKeys = new Map();
/** OFFLINE カード用に保持する最後の正常タイトル per agent key. @type {Map<string, string>} */
const lastTitle = new Map();
/** Latest board lanes (slot → session) — lane press resolves its session here. */
let lastLanes = [];
/** Last widget content key per widget actionid (差分レンダの基準). */
const lastWidgetKey = new Map();
/** bridge fetch の連続全滅パス数（成功で 0 リセット）. */
let bridgeFailStreak = 0;
let paintInFlight = false;
let needsEmptyFlash = true;

/** Stable per-session key for the bookkeeping maps above. */
function sessionKey(tool, agent, slot) {
  const id = agent && typeof agent.id === "string" && agent.id ? agent.id : `empty-${slot}`;
  return `${tool}\u001f${id}`;
}

/** Drop session bookkeeping for sessions that left the board. */
function pruneSessions(liveKeys) {
  for (const map of [lastLogicalState, doneAt, stateSince]) {
    for (const k of map.keys()) {
      if (!liveKeys.has(k)) map.delete(k);
    }
  }
}

/** Forget everything tied to a PHYSICAL key (tile) — session maps are pruned separately. */
function forgetAgentKey(id) {
  keys.delete(id);
  lastKeyState.delete(id);
  lastCardKey.delete(id);
  cardActive.delete(id);
  lastTitle.delete(id);
}

/** Record a verb key registration so guard feedback can flash the right tile. */
function rememberVerbKey(actionid, msg, param) {
  const key = msg.key || param.key;
  // Same-coordinate re-registration (profile/page switch) replaces the entry.
  for (const [id, meta] of verbKeys) {
    if (id !== String(actionid) && String(meta.key) === String(key)) {
      verbKeys.delete(id);
      armedSent.delete(id); // tables that survive re-registration must be swept here
    }
  }
  const uuid = msg.uuid || "com.vibe.deck.status.verb";
  const meta = {
    actionid,
    key,
    uuid,
    device: msg.device,
    controller: msg.controller,
    kind: String(uuid).includes("dial.tool")
      ? "tool"
      : typeof param.widget === "string" && param.widget
        ? "widget"
        : "key",
    widget: typeof param.widget === "string" ? param.widget : "",
    param,
    verb: String(param.verb || param.Verb || "").toLowerCase(),
    tool: activeTool,
  };
  verbKeys.set(String(actionid), meta);
  log("remember key", actionid, key, meta.kind, meta.verb);
  // The profile carries one static icon; repaint for the ACTIVE tool.
  paintKeyIcon(meta);
}

function remember(msg) {
  if (msg.cmd && msg.cmd !== "add") return;
  const param = msg.param || {};
  const slot = Number(param.slot || param.Slot || 1);
  const actionid = msg.actionid || msg.ActionID || param.actionid;
  const key = msg.key || param.key;
  const uuid = msg.uuid || PLUGIN_UUID;
  if (!actionid) return;
  if (
    uuid === "com.vibe.deck.status.verb" ||
    uuid === "com.vibe.deck.status.dial.tool" ||
    uuid === "com.vibe.deck.status.refresh"
  ) {
    rememberVerbKey(actionid, msg, param);
    return;
  }
  if (uuid !== "com.vibe.deck.status.agent") return;
  // Unified layout paints five lanes at once, so never wipe the whole set.
  // A profile/page switch re-registers a lane at the same physical key with a
  // new actionid — replace only the entry occupying that coordinate.
  for (const [id, meta] of keys) {
    if (
      id !== String(actionid) &&
      String(meta.uuid || "").includes(".agent") &&
      String(meta.key) === String(key)
    ) {
      forgetAgentKey(id);
    }
  }
  keys.set(String(actionid), {
    slot: Math.min(8, Math.max(1, slot || 1)),
    // One profile serves every tool: lanes follow the ACTIVE tool, never
    // the (legacy) tool baked into the profile.
    tool: activeTool,
    key,
    actionid,
    uuid,
    device: msg.device,
    controller: msg.controller,
  });
  log("remember", actionid, key, slot, activeTool);
  needsEmptyFlash = true;
}

function item(meta, state) {
  return {
    actionid: meta.actionid,
    key: meta.key,
    uuid: meta.uuid,
    controller: meta.controller || "Keypad",
    device: meta.device || "D200X",
    type: 0,
    state,
  };
}

// Boot wave: after (re)registration the lanes light up slot by slot.
const BOOT_WAVE_STEP_MS = 80;

// ---------------------------------------------------------------------------
// Phase B — dynamic lane cards (plan.md「Phase B — 動的レーンカード」)
// ---------------------------------------------------------------------------

/** Master switch: false = Phase A frames only (fallback path stays live). */
const ENABLE_LANE_CARDS = true;
/** A render taking longer than this counts as a dead renderer (spec: 2s). */
const LANE_RENDER_TIMEOUT_MS = 2000;
/** Backoff before respawning a dead renderer (spec: 30s). */
const LANE_RENDERER_RESPAWN_MS = 30000;

/**
 * Resident Pillow renderer (scripts/lane-renderer.py) over stdin/stdout.
 * One JSON request line in → one base64 (or {"error":...}) line out.
 * Strictly single-flight: a timeout kills the process (a late reply would
 * desync the request/response pairing) and schedules a 30s-backoff respawn.
 * Every failure path resolves null so paint() can fall back to Phase A.
 */
class LaneRenderer {
  constructor() {
    this.proc = null;
    this.buf = "";
    this.pending = null; // { resolve, timer }
    this.blockedUntil = 0;
    this.missingLogged = false;
  }

  /** Locate lane-renderer.py at runtime (deployed copy first, then repo). */
  resolveScript() {
    const candidates = [
      process.env.VIBE_DECK_LANE_RENDERER,
      path.join(__dirname, "lane-renderer.py"),
      path.join(__dirname, "..", "..", "..", "scripts", "lane-renderer.py"),
    ];
    for (const c of candidates) {
      try {
        if (c && fs.existsSync(c)) return c;
      } catch {
        // ignore — treat as missing
      }
    }
    return null;
  }

  /** Can a request be served right now (alive, or spawnable outside backoff)? */
  available() {
    if (!ENABLE_LANE_CARDS) return false;
    if (this.proc) return true;
    if (Date.now() < this.blockedUntil) return false;
    const found = this.resolveScript() !== null;
    if (!found && !this.missingLogged) {
      this.missingLogged = true;
      log("lane-renderer script not found — Phase A frames only");
    }
    return found;
  }

  /** Spawn if needed. Returns true when a live process is ready. */
  ensure() {
    if (this.proc) return true;
    if (Date.now() < this.blockedUntil) return false;
    const script = this.resolveScript();
    if (!script) {
      this.block("script not found");
      return false;
    }
    try {
      const proc = spawn("python3", [script], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.proc = proc;
      this.buf = "";
      // An unhandled stream "error" (EPIPE on a dying renderer) would crash
      // the whole plugin — swallow it; proc "exit" drives the real cleanup.
      proc.stdin.on("error", (err) =>
        log("lane-renderer stdin error", String(err)),
      );
      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (chunk) => this.onData(proc, chunk));
      proc.stderr.on("data", (chunk) =>
        log("lane-renderer stderr", String(chunk).trim().slice(0, 300)),
      );
      proc.on("error", (err) => this.onDeath(proc, `spawn error: ${err}`));
      proc.on("exit", (code, signal) =>
        this.onDeath(proc, `exit code=${code} signal=${signal}`),
      );
      log("lane-renderer spawned", script, "pid", proc.pid);
      return true;
    } catch (err) {
      this.block(`spawn threw: ${err}`);
      return false;
    }
  }

  block(reason) {
    this.blockedUntil = Date.now() + LANE_RENDERER_RESPAWN_MS;
    log("lane-renderer blocked 30s:", reason);
  }

  onDeath(proc, reason) {
    if (this.proc !== proc) return; // stale event from an already-replaced proc
    this.proc = null;
    this.buf = "";
    this.finishPending(null);
    this.block(reason);
  }

  onData(proc, chunk) {
    if (this.proc !== proc) return;
    this.buf += chunk;
    let nl;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (this.pending) {
        this.finishPending(line);
      } else if (line.trim()) {
        log("lane-renderer unexpected reply dropped", line.slice(0, 60));
      }
    }
  }

  finishPending(value) {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    pending.resolve(value);
  }

  /** Kill the process (timeout / desync) and enter the respawn backoff. */
  kill(reason) {
    const proc = this.proc;
    this.proc = null;
    this.buf = "";
    this.finishPending(null);
    this.block(reason);
    if (proc) {
      try {
        proc.kill();
      } catch (err) {
        log("lane-renderer kill failed", String(err));
      }
    }
  }

  /**
   * Render one card. Resolves the raw stdout line, or null on any failure
   * (dead renderer, busy, timeout, write error) — callers fall back to frames.
   */
  request(payload) {
    if (!this.ensure()) return Promise.resolve(null);
    if (this.pending) {
      log("lane-renderer busy, dropping request");
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending = null;
        resolve(null);
        this.kill(`no reply in ${LANE_RENDER_TIMEOUT_MS}ms`);
      }, LANE_RENDER_TIMEOUT_MS);
      this.pending = { resolve, timer };
      try {
        this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        this.finishPending(null);
        this.kill(`stdin write failed: ${err}`);
      }
    });
  }
}

const laneRenderer = new LaneRenderer();

/** Drop all card bookkeeping so the next paint redraws from scratch. */
function resetCardState() {
  lastCardKey.clear();
  cardActive.clear();
}

/**
 * Phase A behavior for a single lane while cards are unavailable for it.
 * Also evicts any stale card so the frame actually overwrites the tile.
 */
function paintFrameFallback(meta, logical, now, sk) {
  if (cardActive.delete(meta.actionid)) {
    lastCardKey.delete(meta.actionid);
    lastKeyState.delete(meta.actionid);
  }
  const frame = frames.frameFor(logical, now, doneAt.get(sk));
  if (lastKeyState.get(meta.actionid) !== frame) {
    client.setState([item(meta, frame)]);
    lastKeyState.set(meta.actionid, frame);
  }
}

/**
 * Phase A frame painting for one tool (boot wave + frame diff), unchanged
 * behavior from before Phase B. `lanes` = [{ meta, agent, logical }].
 */
async function paintToolFrames(tool, lanes, now) {
  const changed = [];
  const labels = [];
  for (const { meta, logical, sk } of lanes) {
    // Falling back from card mode: force a frame send over the stale card.
    if (cardActive.delete(meta.actionid)) {
      lastCardKey.delete(meta.actionid);
      lastKeyState.delete(meta.actionid);
    }
    const frame = frames.frameFor(logical, now, doneAt.get(sk));
    const prevFrame = lastKeyState.get(meta.actionid);
    labels.push(STATE_LABEL[logical] || "?");
    // Diff on the frame index: animated states re-send only when their
    // frame flips; static states stay silent — no constant traffic.
    if (prevFrame !== frame || needsEmptyFlash) {
      changed.push({ meta, state: frame });
      lastKeyState.set(meta.actionid, frame);
    }
  }
  if (!changed.length) return;

  if (needsEmptyFlash) {
    // Boot wave: everything to empty, then light lanes slot by slot.
    needsEmptyFlash = false;
    const ordered = [...changed].sort(
      (a, b) => (a.meta.slot || 0) - (b.meta.slot || 0),
    );
    client.setState(ordered.map((t) => item(t.meta, STATE_INDEX.empty)));
    for (const t of ordered) {
      await sleep(BOOT_WAVE_STEP_MS);
      client.setState([item(t.meta, t.state)]);
    }
    log("boot wave", tool, `${ordered.length}keys`, labels.join(""));
    return;
  }
  client.setState(changed.map((t) => item(t.meta, t.state)));
  // Animation frame flips (breathing/blinking) are not state changes: the
  // label string is per LOGICAL state, so it only logs when a state changed.
  logChanged(`painted ${tool}`, labels.join(""));
}

/**
 * Phase B card painting for the mixed board. Re-renders a lane only when its
 * content key changed; any render failure degrades that lane to Phase A
 * frames for this pass. At night a lane that does not need the operator is
 * switched off; one that does is drawn dimmed.
 */
async function paintLaneCards(lanes, now) {
  for (const { meta, agent, logical, sk } of lanes) {
    if (!lanecards.isRenderableState(logical)) {
      paintFrameFallback(meta, logical, now, sk);
      continue;
    }
    if (nightOn && !NIGHT_VISIBLE.has(logical)) {
      if (lastCardKey.get(meta.actionid) === "night-off") continue;
      client.setState([lanecards.buildCardItem(meta, "png", BLANK_PNG)]);
      lastCardKey.set(meta.actionid, "night-off");
      cardActive.add(meta.actionid);
      lastKeyState.delete(meta.actionid);
      continue;
    }
    const tool = typeof agent.tool === "string" ? agent.tool : "";
    const title = typeof agent.title === "string" ? agent.title : "";
    const detail = typeof agent.detail === "string" ? agent.detail : "";
    const pop = lanecards.wantsPop(logical, now, doneAt.get(sk));
    // 長考アラート: thinking 15分継続で呼吸を速く（content key に含めるので
    // フリップ時の再レンダは1回だけ）。
    const urgent = lanecards.isUrgentThinking(logical, now, stateSince.get(sk));
    const elapsedMin = lanecards.elapsedMinutes(now, stateSince.get(sk));
    const contentKey = lanecards.buildContentKey({
      tool,
      slot: meta.slot,
      state: logical,
      title,
      elapsedMin,
      detail,
      pop,
      urgent,
      dim: nightOn,
    });
    if (lastCardKey.get(meta.actionid) === contentKey) continue;

    const reply = await laneRenderer.request(
      lanecards.buildRenderRequest({
        state: logical,
        title,
        elapsedMin,
        detail,
        pop,
        urgent,
        tool,
        dim: nightOn,
      }),
    );
    const parsed =
      reply === null
        ? { ok: false, error: "renderer unavailable" }
        : lanecards.parseRendererLine(reply);
    if (!parsed.ok) {
      logChanged(`lane card render failed ${meta.slot}`, parsed.error);
      paintFrameFallback(meta, logical, now, sk);
      continue;
    }
    client.setState([lanecards.buildCardItem(meta, parsed.format, parsed.data)]);
    lastCardKey.set(meta.actionid, contentKey);
    cardActive.add(meta.actionid);
    // The card owns the tile now — drop the frame diff so a later fallback
    // (or blink) is guaranteed to repaint instead of assuming its old frame.
    lastKeyState.delete(meta.actionid);
  }
}

/**
 * 機能1c — bridge 不達時の全レーン OFFLINE 表示。タイトルは最後に見えた
 * ものを維持。レンダラが死んでいれば Phase A フォールバック（empty 灰）に
 * 落ちる — bridge 不達とレンダラ死亡は独立に起こるため両対応。
 */
async function paintOffline(now) {
  const useCards = !needsEmptyFlash && laneRenderer.available();
  const sent = [];
  for (const meta of keys.values()) {
    if (!useCards) {
      paintFrameFallback(meta, "offline", now);
      continue;
    }
    const title = lastTitle.get(meta.actionid) || "";
    const contentKey = lanecards.buildContentKey({
      tool: "",
      slot: meta.slot,
      state: "offline",
      title,
      elapsedMin: 0,
      detail: "",
      pop: false,
      urgent: false,
    });
    if (lastCardKey.get(meta.actionid) === contentKey) continue;
    const reply = await laneRenderer.request(
      lanecards.buildRenderRequest({
        state: "offline",
        title,
        elapsedMin: 0,
        detail: "",
        pop: false,
        urgent: false,
      }),
    );
    const parsed =
      reply === null
        ? { ok: false, error: "renderer unavailable" }
        : lanecards.parseRendererLine(reply);
    if (!parsed.ok) {
      log("offline card render failed", `slot=${meta.slot}`, parsed.error);
      paintFrameFallback(meta, "offline", now);
      continue;
    }
    client.setState([lanecards.buildCardItem(meta, parsed.format, parsed.data)]);
    lastCardKey.set(meta.actionid, contentKey);
    cardActive.add(meta.actionid);
    lastKeyState.delete(meta.actionid);
    sent.push(String(meta.slot));
  }
  if (sent.length) logChanged("painted offline", sent.join(" "));
}

/** One log line, only when some lane's logical state actually changed. */
function logLaneStates(lanes) {
  const sig = [...lanes]
    .sort((a, b) => a.meta.slot - b.meta.slot)
    .map((l) => `${l.meta.slot}:${l.agent.tool || "-"}/${l.logical}`)
    .join(" ");
  logChanged("lane states", sig);
}

/** Night on/off: control keys go dark or get their icons back. */
function setNight(on) {
  if (on === nightOn) return;
  nightOn = on;
  armedSent.clear();
  // Lanes and gauges re-render with the new look on this very pass.
  resetCardState();
  lastWidgetKey.clear();
  repaintControls();
  log("night", on ? "on" : "off", board?.night?.reason || "");
}

/**
 * Live gauges on Page 1: Inbox (what needs you), Fuel (plan / context room),
 * Health (background jobs). Painted from /board, diffed by content.
 */
async function paintWidgets(b) {
  if (fuelDetail && Date.now() >= fuelDetailUntil) fuelDetail = null;
  for (const meta of verbKeys.values()) {
    if (meta.kind !== "widget") continue;
    const view = lanecards.widgetView(meta.widget, b, nightOn, { fuelDetail });
    if (!view) continue;
    const key = JSON.stringify(view);
    if (lastWidgetKey.get(meta.actionid) === key) continue;
    if (view.off) {
      client.setState([lanecards.buildCardItem(meta, "png", BLANK_PNG)]);
      lastWidgetKey.set(meta.actionid, key);
      logChanged(`widget ${meta.widget}`, "off (night)");
      continue;
    }
    const reply = await laneRenderer.request({
      kind: "widget",
      widget: meta.widget,
      data: view.data,
      dim: view.dim === true,
    });
    const parsed =
      reply === null
        ? { ok: false, error: "renderer unavailable" }
        : lanecards.parseRendererLine(reply);
    if (!parsed.ok) {
      logChanged(`widget render failed ${meta.widget}`, parsed.error);
      continue; // keep the static icon; retry next pass
    }
    client.setState([lanecards.buildCardItem(meta, parsed.format, parsed.data)]);
    lastWidgetKey.set(meta.actionid, key);
    // The fuel key's refill countdown changes every minute — log only the
    // numbers that matter (page + % left), not every redraw.
    const sig =
      meta.widget === "fuel" && view.data
        ? view.data.mode === "detail"
          ? `detail ${view.data.tool}`
          : (view.data.cols || []).map((c) => `${c.tool}:${c.big ?? "-"}`).join(" ") || "no data"
        : key.slice(0, 160);
    logChanged(`widget ${meta.widget}`, sig);
  }
}

async function paint() {
  if ((!keys.size && !verbKeys.size) || paintInFlight) return;
  paintInFlight = true;
  try {
    let b = null;
    try {
      b = await fetchJson(`${BRIDGE}/board`);
    } catch (err) {
      logChanged("bridge fetch failed", String(err)); // not every 150ms tick
    }
    const now = Date.now();
    if (!b || !Array.isArray(b.lanes)) {
      bridgeFailStreak += 1;
      // 3回連続で失敗したら OFFLINE 表示（復帰時は state 差分で自動再描画）。
      if (lanecards.isBridgeOffline(bridgeFailStreak)) await paintOffline(now);
      return;
    }
    bridgeFailStreak = 0;
    lastLogged.delete("bridge fetch failed");
    board = b;
    lastLanes = b.lanes;
    setNight(Boolean(b.night && b.night.night) && Date.now() >= nightWakeUntil);

    /** @type {{ meta: any, agent: any, logical: string, sk: string }[]} */
    const lanes = [];
    const liveSessions = new Set();
    for (const meta of keys.values()) {
      const agent = b.lanes.find((a) => a && a.slot === meta.slot) || { state: "empty" };
      const state = typeof agent.state === "string" ? agent.state : "empty";
      const sk = sessionKey(agent.tool || "none", agent, meta.slot);
      liveSessions.add(sk);
      // The bridge already folded read receipts in (done → done_old / idle).
      // Elapsed time counts from the real state change, so done_old is
      // tracked as done.
      const tracked = state === "done_old" ? "done" : state;
      const prev = lastLogicalState.get(sk);
      if (tracked !== prev) stateSince.set(sk, now);
      if (tracked === "done" && prev !== "done") doneAt.set(sk, now);
      else if (tracked !== "done") doneAt.delete(sk);
      lastLogicalState.set(sk, tracked);
      if (typeof agent.title === "string" && agent.title) {
        lastTitle.set(meta.actionid, agent.title);
      }
      lanes.push({ meta, agent, logical: state, sk });
    }
    pruneSessions(liveSessions);

    // The dial splash only covers control keys — lanes keep updating.
    if (lanes.length) {
      logLaneStates(lanes);
      // Boot wave always runs on Phase A frames; cards take over next tick.
      if (!needsEmptyFlash && laneRenderer.available()) {
        await paintLaneCards(lanes, now);
      } else {
        await paintToolFrames("board", lanes, now);
      }
    }
    if (laneRenderer.available()) await paintWidgets(b);
    paintArmedVerbs(b, now);
  } finally {
    paintInFlight = false;
  }
}

// When an approval is pending, the Accept key itself blinks orange so the
// eye lands on it (Accept now lives on Page 3; Page 1's Inbox turns orange).
const ENABLE_ARMED_BLINK = true;
const ARMED_BLINK_MS = 500;
const ARMED_STATE_INDEX = 2;
const armedSent = new Map(); // verb actionid -> last sent state index

function paintArmedVerbs(b, now) {
  if (!ENABLE_ARMED_BLINK || nightOn) return;
  for (const id of armedSent.keys()) {
    if (!verbKeys.has(id)) armedSent.delete(id);
  }
  // Only the ACTIVE tool's question arms Accept — that is where it sends.
  const anyInput = (b.lanes || []).some(
    (l) => l && l.state === "needs_input" && l.tool === activeTool,
  );
  for (const meta of verbKeys.values()) {
    if (meta.verb !== "accept") continue;
    const want = anyInput
      ? Math.floor(now / ARMED_BLINK_MS) % 2 === 0
        ? ARMED_STATE_INDEX
        : 0
      : 0;
    const prev = armedSent.get(meta.actionid) ?? 0;
    if (want !== prev) {
      // "Off" = the themed icon again (state 0 would show the profile's
      // static icon, which may belong to another tool).
      if (want === 0) paintKeyIcon(meta);
      else client.setState([item(meta, want)]);
      armedSent.set(meta.actionid, want);
    }
  }
}

// ---------------------------------------------------------------------------
// Unified verb layer (plan.md「プラグイン新機能」)
// ---------------------------------------------------------------------------

const FOCUS_SETTLE_MS = 250;
const FOCUS_MAX_ATTEMPTS = 2; // bounded retry — never loop forever
let verbInFlight = false;

// --- Guard feedback (Phase A) ----------------------------------------------
// Experimental: flash the pressed verb key to its "Blocked" state (index 1).
// The profile wires verb keys with ViewParam icons whose interaction with
// setState is unverified on-device — flip to false to fall back to sound only.
const ENABLE_VERB_FLASH = true;
const VERB_FLASH_MS = 400;
const GUARD_SOUND = "/System/Library/Sounds/Basso.aiff";

/** Fire-and-forget warning sound. Never throws, never blocks the verb path. */
function playGuardSound() {
  if (process.env.VIBE_DECK_NO_SOUND === "1") return; // tests / quiet mode
  try {
    const child = spawn("afplay", [GUARD_SOUND], {
      stdio: "ignore",
      detached: true,
    });
    child.on("error", (err) => log("guard sound spawn error", String(err)));
    child.unref();
  } catch (err) {
    log("guard sound threw", String(err));
  }
}

/** Flash the blocked frame on the verb key that was pressed, then restore. */
async function flashVerbKey(actionid) {
  if (!actionid) return;
  const meta = verbKeys.get(String(actionid));
  if (!meta) {
    log("verb flash: key not registered, skip", actionid);
    return;
  }
  client.setState([item(meta, 1)]); // States[1] = Blocked
  await sleep(VERB_FLASH_MS);
  paintKeyIcon(meta); // back to the active tool's icon
}

/** Fetch the full /status snapshot. Returns null when unreachable (= guard fails safe). */
async function fetchStatus(tool) {
  try {
    const status = await fetchJson(
      `${BRIDGE}/status?tool=${encodeURIComponent(tool)}`,
    );
    return status && typeof status === "object" ? status : null;
  } catch (err) {
    log("verb: bridge unreachable", String(err));
    return null;
  }
}

/**
 * Deliver a key step to the tool's app with ONE osascript that checks the
 * frontmost process itself (verbs.buildGuardedStepScript): if anything else
 * is in front the script sends nothing. Fast path: when the tool is already
 * frontmost (the usual case) it goes out at once — no activate, no settle
 * delay; otherwise activate and retry (bounded).
 */
async function focusAndSendStep(step, tool, label) {
  const app = verbs.appForTool(tool);
  const script = verbs.buildGuardedStepScript(step, tool);
  if (!app || !script) {
    log("verb: no app/key mapping", label, tool);
    return false;
  }
  for (let attempt = 0; attempt <= FOCUS_MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      activateApp(app);
      await sleep(FOCUS_SETTLE_MS);
    }
    let out;
    try {
      out = await runOsascript(script);
    } catch (err) {
      log("verb: send failed", label, tool, String(err));
      return false;
    }
    const res = verbs.parseGuardedResult(out);
    if (res.sent) return true;
    if (attempt > 0) {
      log(
        "verb: not sent — frontmost mismatch",
        `expected=${app}`,
        `actual=${res.frontmost}`,
        res.error || "",
        `attempt=${attempt}`,
      );
    }
  }
  return false;
}

function focusAndSend(verbName, tool) {
  return focusAndSendStep(verbs.getVerbSpec(verbName, tool), tool, verbName);
}

/** A deck key that is a plain hotkey / text paste for the active tool. */
async function handleStepAction(step, tool, label) {
  if (verbInFlight) {
    log("key: busy, dropping", label, tool);
    return;
  }
  verbInFlight = true;
  try {
    const ok = await focusAndSendStep(step, tool, label);
    log(ok ? "key: sent" : "key: not delivered", label, tool);
  } finally {
    verbInFlight = false;
  }
}

/** Route a control-key press: named verb, hotkey or text — for the ACTIVE tool. */
function handleKeyPress(param, actionid) {
  if (typeof param?.widget === "string" && param.widget) {
    return handleWidgetPress(param.widget);
  }
  const tool = activeTool;
  const spec = verbs.resolveKeySpec(param, tool);
  const label = String(param?.name || param?.verb || param?.icon || "key");
  if (!spec) {
    log("key: nothing mapped for tool", label, tool);
    playGuardSound();
    return Promise.resolve();
  }
  if (spec.verb) return handleVerbAction(spec.verb, tool, actionid);
  return handleStepAction(spec.step, tool, label);
}

/**
 * Full verb pipeline: bridge status → guard (bridge ok / fresh / visible
 * lanes) → activate → single guarded send. Logs every branch.
 */
async function handleVerbAction(verbName, tool, actionid) {
  if (!verbs.isValidVerb(verbName)) {
    log("verb: unknown verb, ignoring", verbName);
    return;
  }
  if (!tool) {
    log("verb: tool could not be determined, ignoring", verbName);
    return;
  }
  if (!verbs.isVerbSupported(verbName, tool)) {
    // No shortcut exists in that app (e.g. Antigravity Diff/Mode): send
    // nothing and do not even steal focus.
    log("verb: unsupported for tool, ignoring", verbName, tool);
    playGuardSound();
    return;
  }
  if (verbInFlight) {
    log("verb: busy, dropping", verbName, tool);
    return;
  }
  verbInFlight = true;
  try {
    // Guarded verbs need bridge state; unguarded ones skip the round-trip.
    const needsGuard = verbs.GUARDED_VERBS.includes(verbName);
    const status = needsGuard ? await fetchStatus(tool) : null;
    const guard = verbs.evaluateStatusGuard(verbName, tool, status);
    if (!guard.allowed) {
      log("verb: guard blocked", verbName, tool, guard.reason);
      playGuardSound();
      if (ENABLE_VERB_FLASH) {
        await flashVerbKey(actionid).catch((err) =>
          log("verb flash error", String(err)),
        );
      }
      return;
    }
    log("verb: guard ok", verbName, tool, guard.reason);

    if (await focusAndSend(verbName, tool)) {
      log("verb: sent", verbName, tool);
    } else {
      log("verb: not delivered", verbName, tool);
    }
  } finally {
    verbInFlight = false;
  }
}

// --- Tool key -----------------------------------------------------------------
// Studio never delivers dial events to plugins (the dials send Hyper combos
// that the dial-hotkeys resident forwards to the bridge → deckLoop). The
// Page 3 "Tool" KEY (dial.tool, mode "cycle") cycles the active tool too.

/** Route a dial.* `run` (key press). Returns true when handled. */
function handleDialPress(action, param) {
  const a = String(action || "");
  if (!a.includes("dial.tool")) return false;
  // Tool key → bridge cycles; the switch comes back over /deck/wait.
  requestJson(`${BRIDGE}/tool/next`, "POST")
    .then((r) => log("tool key: next ->", r?.tool))
    .catch((err) => log("tool key: bridge unreachable", String(err)));
  return true;
}

client.on("add", remember);
/**
 * Touch-to-wake. Returns true when the press was only a wake-up: a key that
 * was dark at night must not fire an action the operator could not see.
 * Lit lanes (a question / an error) still act on the first press.
 */
function wakeFromNight(a, msg, param) {
  if (!nightOn) return false;
  nightWakeUntil = Date.now() + NIGHT_WAKE_MS;
  let litLane = false;
  if (a.includes("agent")) {
    const actionid = String(msg.actionid || msg.ActionID || param.actionid || "");
    const slot = (actionid && keys.get(actionid)?.slot) ?? Number(param.slot || param.Slot || 0);
    const lane = (lastLanes || []).find((l) => l && Number(l.slot) === Number(slot));
    litLane = Boolean(lane && NIGHT_VISIBLE.has(String(lane.state)));
  }
  setNight(false);
  log("night: woken by key", litLane ? "(lit lane, acting)" : "(wake only)");
  paint().catch((e) => log("paint error", String(e)));
  return !litLane;
}

client.on("run", async (msg) => {
  const action = msg.action || msg.Action || msg.uuid || "";
  const param = msg.param || {};
  const a = String(action);
  if (wakeFromNight(a, msg, param)) return;
  if (a.includes(".verb")) {
    const actionid = msg.actionid || msg.ActionID || param.actionid;
    handleKeyPress(param, actionid).catch((e) => log("verb run error", String(e)));
    return;
  }
  if (handleDialPress(a, param)) return;
  if (a.includes("refresh")) {
    lastKeyState.clear();
    resetCardState();
    lastWidgetKey.clear();
    needsEmptyFlash = true;
    for (const meta of verbKeys.values()) paintKeyIcon(meta);
    await paint();
    return;
  }
  if (a.includes("agent")) {
    handleAgentPress(msg, param);
  }
});

/** Focus one session: cursor:// deep link, its app, or the tool's app. */
function focusSession(tool, focus) {
  if (focus?.kind === "open_url") {
    openUrl(focus.payload);
    return `open_url ${focus.payload}`;
  }
  if (focus?.kind === "activate_app") {
    activateApp(focus.payload);
    return `activate ${focus.payload}`;
  }
  const app = verbs.appForTool(tool) || verbs.appForTool(activeTool);
  if (app) activateApp(app);
  return `activate fallback ${app}`;
}

/**
 * The operator picked a session (lane or Inbox): mark it read, point the
 * control keys at its tool (quietly — no splash), bring it to the front.
 */
function selectSession(item, focus, why) {
  const tool = item && item.tool;
  if (!verbs.isValidTool(tool)) return false;
  const q = `tool=${encodeURIComponent(tool)}&id=${encodeURIComponent(String(item.id || ""))}`;
  requestJson(`${BRIDGE}/ack?${q}`, "POST").catch((err) =>
    log("ack failed", String(err)),
  );
  if (tool !== activeTool) {
    applyTool(tool, why, true); // repaint now; the bridge echo is a no-op
    requestJson(`${BRIDGE}/tool/set?tool=${encodeURIComponent(tool)}&quiet=1`, "POST").catch(
      (err) => log("tool set failed", String(err)),
    );
  }
  log(why, tool, String(item.state || ""), focusSession(tool, focus));
  return true;
}

/** Widget keys: Inbox jumps to the next thing that needs you; Health rechecks. */
async function handleWidgetPress(widget) {
  if (widget === "inbox") {
    const next = board?.inbox?.next;
    if (!next) {
      log("inbox press: nothing waiting");
      return;
    }
    // Validate the focus target exactly like a lane's (allowlisted apps / cursor://).
    const focus = lanecards.resolveFocusAction(
      [{ slot: 1, focusAction: next.focusAction }],
      1,
    );
    selectSession(next, focus, "inbox press");
    return;
  }
  if (widget === "fuel") {
    // Press: summary → Claude → Codex → Gemini → summary (each page 10 s).
    const wasSummary = !fuelDetail;
    fuelDetail = lanecards.nextFuelDetail(fuelDetail, board?.plan);
    fuelDetailUntil = Date.now() + FUEL_DETAIL_MS;
    if (wasSummary) {
      requestJson(`${BRIDGE}/plan/refresh`, "POST").catch((err) =>
        log("plan refresh failed", String(err)),
      );
    }
    log("fuel press:", fuelDetail || "summary");
    if (board) paintWidgets(board).catch((e) => log("paint error", String(e)));
    return;
  }
  if (widget === "health") {
    requestJson(`${BRIDGE}/health/recheck`, "POST").catch((err) =>
      log("health recheck failed", String(err)),
    );
    log("health press: recheck");
    return;
  }
  log("widget press: no action", widget);
}

/**
 * レーン（agent キー）押下: そのセッションを既読にし、操作キーの宛先を
 * そのツールに切り替え（スプラッシュなし）、前面化する。空きレーンは
 * 今のツールのアプリを前面化するだけ。
 */
function handleAgentPress(msg, param) {
  const actionid = String(
    msg.actionid || msg.ActionID || param.actionid || "",
  );
  const meta = actionid ? keys.get(actionid) : undefined;
  const slot = meta?.slot ?? Number(param.slot || param.Slot || 0);
  const lane = (lastLanes || []).find((a) => a && Number(a.slot) === Number(slot));
  if (lane && lane.tool) {
    selectSession(lane, lanecards.resolveFocusAction(lastLanes, slot), `agent press slot=${slot}`);
    return;
  }
  log("agent press: empty lane", `slot=${slot}`, focusSession(activeTool, null));
}

const host = process.argv[2] || "127.0.0.1";
const port = process.argv[3] || "2394";
log("boot", { host, port, argv: process.argv.slice(2), paintMs: PAINT_MS });
client.connect(host, port);
setInterval(() => {
  paint().catch((e) => log("paint error", String(e)));
}, PAINT_MS);
// Tool switches + dial gestures (dial-hotkeys resident → bridge) arrive by
// long-poll, so they land within milliseconds instead of on a poll tick.
deckLoop().catch((e) => log("deck loop died", String(e)));
