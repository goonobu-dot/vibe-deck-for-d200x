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
const PROFILES_DIR = path.join(
  process.env.HOME,
  "Library/Application Support/Ulanzi/UlanziDeck/ProfilesV2",
);
const SETTING_PATH = path.join(
  process.env.HOME,
  "Library/Application Support/Ulanzi/UlanziDeck/config/setting.json",
);
const RING_OVERRIDE = path.join(
  process.env.HOME,
  "Library/Application Support/Ulanzi/UlanziDeck/Plugins/com.vibe.deck.status.ulanziPlugin/profile-ring.json",
);
const PAINT_MS = 150;
const PENDING_POLL_MS = 1000;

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
      // polling the bridge and steals /profile/pending from the live plugin.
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

function requestJson(url, method = "GET") {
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
    req.setTimeout(2000, () => {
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

function scanProfilesDir() {
  if (!fs.existsSync(PROFILES_DIR)) return [];
  const out = [];
  for (const dir of fs.readdirSync(PROFILES_DIR)) {
    if (!dir.endsWith(".ulanziProfile")) continue;
    const manifest = path.join(PROFILES_DIR, dir, "manifest.json");
    const j = readJson(manifest, null);
    if (!j?.Name) continue;
    // Prefer D200X profiles; keep unknowns too so ring matches Studio list.
    out.push({
      name: j.Name,
      uuid: dir.replace(/\.ulanziProfile$/, ""),
      model: j.Device?.Model || "",
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name, "ja"));
  return out;
}

function listProfiles() {
  const override = readJson(RING_OVERRIDE, null);
  if (Array.isArray(override?.names) && override.names.length) {
    // Ring override narrows the cycle; resolve real UUIDs so host
    // switch payloads keep working (missing profiles resolve to null).
    const scanned = scanProfilesDir();
    return override.names.map((name) => ({
      name,
      uuid: scanned.find((p) => p.name === name)?.uuid || null,
    }));
  }
  return scanProfilesDir();
}

function currentProfileName() {
  const setting = readJson(SETTING_PATH, {});
  return String(setting.CurrentProfile || "");
}

function writeCurrentProfile(name) {
  const setting = readJson(SETTING_PATH, {});
  setting.CurrentProfile = name;
  writeFileAtomic(SETTING_PATH, JSON.stringify(setting, null, "\t") + "\n");
  // Also update setting_source device entry when present
  const srcPath = SETTING_PATH.replace("setting.json", "setting_source.json");
  const src = readJson(srcPath, null);
  if (src && Array.isArray(src.Devices)) {
    for (const d of src.Devices) {
      if (d.DeviceType === "D200X" || d.CurrentDevice) {
        d.CurrentProfile = name;
      }
    }
    writeFileAtomic(srcPath, JSON.stringify(src));
  }
}

// Studio exposes no host API for switching profiles: stock plugins declare
// none, every WS payload shape is ignored, and the Qt window publishes no
// accessible controls to click. The one reliable path is writing
// CurrentProfile to the settings and relaunching Studio, which honors it at
// boot. Rotation ticks are debounced so a multi-step turn restarts once.
const SWITCH_SETTLE_MS = 1200;
let pendingSwitch = null; // { name, uuid }
let switchTimer = null;

function toolFromProfileName(name) {
  const n = String(name || "").toLowerCase();
  if (n.includes("claude")) return "claude";
  if (n.includes("codex")) return "codex";
  if (n.includes("cursor")) return "cursor";
  if (n.includes("gemini")) return "gemini";
  return null;
}

/** The profile Studio is really showing = whichever lanes registered last. */
function activeToolFromKeys() {
  for (const meta of keys.values()) {
    if (String(meta.uuid || "").includes(".agent")) return meta.tool;
  }
  return null;
}

function notify(text, subtitle) {
  runOsascript(verbs.buildNotificationScript(text, subtitle)).catch((err) =>
    log("notify failed", String(err)),
  );
}

function commitProfileSwitch() {
  const target = pendingSwitch;
  pendingSwitch = null;
  if (!target?.name) return;
  if (toolFromProfileName(target.name) === activeToolFromKeys()) {
    log("profile switch: target already live, skip restart", target.name);
    return;
  }
  writeCurrentProfile(target.name);
  log("host profile switch ->", target.name, target.uuid || "", "(relaunch)");
  // Kill Studio by PID (our grandparent): macOS pkill refuses to signal its
  // own ancestors, so a pattern-based pkill from inside Studio's process tree
  // silently spares Studio. Detached so the sequence survives us dying too.
  const studioPid = process.ppid;
  const swLog = `${process.env.HOME}/Library/Logs/vibe-deck-switch.log`;
  const sh =
    `exec >> '${swLog}' 2>&1; echo "[$(date)] relaunch start ppid=${studioPid}"; ` +
    `/bin/sleep 0.4; kill ${studioPid}; echo "kill rc=$?"; ` +
    `/bin/sleep 2; kill -0 ${studioPid} 2>/dev/null && { kill -9 ${studioPid}; echo "kill9"; }; ` +
    '/bin/sleep 0.5; /usr/bin/open -a "Ulanzi Studio"; echo "open rc=$?"';
  try {
    const child = spawn("/bin/sh", ["-c", sh], {
      stdio: "ignore",
      detached: true,
    });
    child.on("error", (err) => log("relaunch spawn error", String(err)));
    child.unref();
    log("relaunch spawned pid", child.pid);
  } catch (err) {
    log("relaunch spawn threw", String(err));
  }
}

function applyHostProfileSwitch(target) {
  if (!target?.name) return;
  pendingSwitch = { name: target.name, uuid: target.uuid || "" };
  if (switchTimer) clearTimeout(switchTimer);
  switchTimer = setTimeout(() => {
    switchTimer = null;
    commitProfileSwitch();
  }, SWITCH_SETTLE_MS);
  notify(`→ ${target.name}`, "Vibe Deck — Tool");
  log("profile switch queued", target.name);
}

function switchProfile(direction) {
  const profiles = listProfiles();
  if (!profiles.length) {
    log("profile ring empty");
    return;
  }
  // Walk the ring from the pending pick (mid-debounce) or the live profile.
  const cur = pendingSwitch?.name || currentProfileName();
  let idx = profiles.findIndex((p) => p.name === cur);
  if (idx < 0) {
    const live = activeToolFromKeys();
    idx = profiles.findIndex((p) => toolFromProfileName(p.name) === live);
    if (idx < 0) idx = 0;
  }
  const next =
    profiles[
      (idx + (direction === "prev" ? -1 : 1) + profiles.length) % profiles.length
    ];
  if (!next) return;
  applyHostProfileSwitch(next);
  log("profile switch", direction, cur, "->", next.name, `(${profiles.length})`);
}

let pendingPollInFlight = false;

/** POST (consuming) poll, one at a time — the next starts only after this ends. */
async function pollPendingProfile() {
  if (pendingPollInFlight) return;
  pendingPollInFlight = true;
  try {
    const data = await requestJson(`${BRIDGE}/profile/pending?consume=1`, "POST");
    if (data?.pending?.name) {
      applyHostProfileSwitch(data.pending);
    }
  } catch {
    // bridge may be briefly down
  } finally {
    pendingPollInFlight = false;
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
/** 機能1a — レーン押下（既読）時刻 per session. @type {Map<string, number>} */
const ackAt = new Map();
/** OFFLINE カード用に保持する最後の正常タイトル per agent key. @type {Map<string, string>} */
const lastTitle = new Map();
/** 機能2 — ツールごとの最新 /status agents スナップショット. @type {Map<string, any[]>} */
const lastAgents = new Map();
/** bridge fetch の連続全滅パス数（成功で 0 リセット）. */
let bridgeFailStreak = 0;
let paintInFlight = false;
let needsEmptyFlash = true;

/** Stable per-session key for the bookkeeping maps above. */
function sessionKey(tool, agent, slot) {
  const id = agent && typeof agent.id === "string" && agent.id ? agent.id : `empty-${slot}`;
  return `${tool}\u001f${id}`;
}

/** Drop session bookkeeping for sessions that left the board of `tool`. */
function pruneSessions(tool, liveKeys) {
  const prefix = `${tool}\u001f`;
  for (const map of [lastLogicalState, doneAt, stateSince, ackAt]) {
    for (const k of map.keys()) {
      if (k.startsWith(prefix) && !liveKeys.has(k)) map.delete(k);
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
  verbKeys.set(String(actionid), {
    actionid,
    key,
    uuid: "com.vibe.deck.status.verb",
    device: msg.device,
    controller: msg.controller,
    verb: String(param.verb || param.Verb || "").toLowerCase(),
    tool: String(param.tool || param.Tool || "").toLowerCase(),
  });
  log("remember verb key", actionid, key, param.verb || param.Verb || "");
}

function remember(msg) {
  if (msg.cmd && msg.cmd !== "add") return;
  const param = msg.param || {};
  const slot = Number(param.slot || param.Slot || 1);
  const tool = String(param.tool || param.Tool || "cursor").toLowerCase();
  const actionid = msg.actionid || msg.ActionID || param.actionid;
  const key = msg.key || param.key;
  const uuid = msg.uuid || PLUGIN_UUID;
  if (!actionid) return;
  if (uuid === "com.vibe.deck.status.verb") {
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
    tool: verbs.isValidTool(tool) ? tool : "cursor",
    key,
    actionid,
    uuid,
    device: msg.device,
    controller: msg.controller,
  });
  log("remember", actionid, key, slot, tool);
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
 * Phase B card painting for one tool. Re-renders a lane only when its
 * content key (tool|slot|state|title|elapsed-min|detail|pop) changed; any
 * render failure degrades that lane to Phase A frames for this pass.
 */
async function paintToolCards(tool, lanes, now) {
  for (const { meta, agent, logical, sk } of lanes) {
    if (!lanecards.isRenderableState(logical)) {
      paintFrameFallback(meta, logical, now, sk);
      continue;
    }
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
    // No per-render log: lane-state changes are logged by logLaneStates();
    // elapsed-minute / pop re-renders are not state changes.
  }
}

/**
 * 機能1c — bridge 不達時の全レーン OFFLINE 表示。タイトルは最後に見えた
 * ものを維持。レンダラが死んでいれば Phase A フォールバック（empty 灰）に
 * 落ちる — bridge 不達とレンダラ死亡は独立に起こるため両対応。
 */
async function paintToolOffline(tool, now) {
  const useCards = !needsEmptyFlash && laneRenderer.available();
  const sent = [];
  for (const meta of keys.values()) {
    if (meta.tool !== tool) continue;
    if (!useCards) {
      paintFrameFallback(meta, "offline", now);
      continue;
    }
    const title = lastTitle.get(meta.actionid) || "";
    const contentKey = lanecards.buildContentKey({
      tool,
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
  if (sent.length) logChanged(`painted offline ${tool}`, sent.join(" "));
}

/** One log line per tool, only when some lane's logical state actually changed. */
function logLaneStates(tool, lanes) {
  const sig = [...lanes]
    .sort((a, b) => a.meta.slot - b.meta.slot)
    .map((l) => `${l.meta.slot}:${l.logical}`)
    .join(" ");
  logChanged(`lane states ${tool}`, sig);
}

async function paint() {
  if (!keys.size || paintInFlight) return;
  paintInFlight = true;
  try {
    const tools = new Set([...keys.values()].map((k) => k.tool));
    let successCount = 0;
    let failureCount = 0;
    for (const tool of tools) {
      let status = null;
      try {
        status = await fetchJson(
          `${BRIDGE}/status?tool=${encodeURIComponent(tool)}`,
        );
        successCount += 1;
      } catch (err) {
        failureCount += 1;
        logChanged("bridge fetch failed", String(err)); // not every 150ms tick
      }
      const now = Date.now();
      if (!status) {
        // 3回連続で全滅したら OFFLINE 表示（復帰時は state 差分で自動再描画）。
        if (lanecards.isBridgeOffline(bridgeFailStreak)) {
          await paintToolOffline(tool, now);
        }
        continue;
      }
      bridgeFailStreak = 0;
      lastLogged.delete("bridge fetch failed");
      const agents = status.agents || [];
      // 機能2: レーン押下時の focusAction 解決用に最新スナップショットを保持。
      lastAgents.set(tool, agents);
      /** @type {{ meta: any, agent: any, logical: string, sk: string }[]} */
      const lanes = [];
      const liveSessions = new Set();
      for (const meta of keys.values()) {
        if (meta.tool !== tool) continue;
        const agent = agents.find((a) => a.slot === meta.slot) || {
          state: "empty",
        };
        const bridgeState =
          typeof agent.state === "string" ? agent.state : "empty";
        const sk = sessionKey(tool, agent, meta.slot);
        liveSessions.add(sk);
        const prevLogical = lastLogicalState.get(sk);
        // Track when the SESSION entered its current state (経過時間の起点).
        // done→done_old は表示上の変換なので起点はブリッジ状態で数える。
        if (bridgeState !== prevLogical) {
          stateSince.set(sk, now);
        }
        // Track the moment a session ENTERS done — drives the pop frame/GIF.
        if (bridgeState === "done" && prevLogical !== "done") {
          doneAt.set(sk, now);
        } else if (bridgeState !== "done") {
          doneAt.delete(sk);
        }
        lastLogicalState.set(sk, bridgeState);
        if (typeof agent.title === "string" && agent.title) {
          lastTitle.set(meta.actionid, agent.title);
        }
        // 機能1a: 既読(ack)・90秒経過を織り込んだ表示上の状態に変換。
        const logical = lanecards.effectiveLaneState({
          state: bridgeState,
          updatedAt: Number(agent.updatedAt),
          ackAt: ackAt.get(sk),
          nowMs: now,
        });
        lanes.push({ meta, agent, logical, sk });
      }
      pruneSessions(tool, liveSessions);
      if (!lanes.length) continue;

      logLaneStates(tool, lanes);
      // Boot wave always runs on Phase A frames; cards take over next tick.
      if (!needsEmptyFlash && laneRenderer.available()) {
        await paintToolCards(tool, lanes, now);
      } else {
        await paintToolFrames(tool, lanes, now);
      }
      paintArmedVerbs(tool, lanes, now);
    }
    if (successCount === 0 && failureCount > 0) {
      bridgeFailStreak += 1;
    }
  } finally {
    paintInFlight = false;
  }
}

// When an approval is pending, the Accept key itself blinks orange so the
// eye lands on the choice: Accept / Reject / Stop. State 2 = "Armed".
const ENABLE_ARMED_BLINK = true;
const ARMED_BLINK_MS = 500;
const ARMED_STATE_INDEX = 2;
const armedSent = new Map(); // verb actionid -> last sent state index

function paintArmedVerbs(tool, lanes, now) {
  if (!ENABLE_ARMED_BLINK) return;
  for (const id of armedSent.keys()) {
    if (!verbKeys.has(id)) armedSent.delete(id);
  }
  const anyInput = lanes.some((l) => l.logical === "needs_input");
  for (const meta of verbKeys.values()) {
    if (meta.verb !== "accept") continue;
    if (meta.tool && meta.tool !== tool) continue;
    const want = anyInput
      ? Math.floor(now / ARMED_BLINK_MS) % 2 === 0
        ? ARMED_STATE_INDEX
        : 0
      : 0;
    const prev = armedSent.get(meta.actionid) ?? 0;
    if (want !== prev) {
      client.setState([item(meta, want)]);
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
  client.setState([item(meta, 0)]); // States[0] = default
}

/** Infer the tool from ActionParam, falling back to the current profile name. */
function toolFromContext(param) {
  const raw = String(param?.tool || param?.Tool || "").toLowerCase();
  if (verbs.isValidTool(raw)) return raw;
  const profile = currentProfileName().toLowerCase();
  if (profile.includes("claude")) return "claude";
  if (profile.includes("codex")) return "codex";
  if (profile.includes("cursor")) return "cursor";
  if (profile.includes("gemini")) return "gemini";
  return null;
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
 * Activate the tool's app, then deliver the keys with ONE osascript that
 * checks the frontmost process itself (verbs.buildGuardedVerbScript): if the
 * focus moved to anything else the script sends nothing and reports it.
 * Bounded retry — never loops forever.
 */
async function focusAndSend(verbName, tool) {
  const app = verbs.appForTool(tool);
  const script = verbs.buildGuardedVerbScript(verbName, tool);
  if (!app || !script) {
    log("verb: no app/key mapping", verbName, tool);
    return false;
  }
  for (let attempt = 1; attempt <= FOCUS_MAX_ATTEMPTS; attempt++) {
    activateApp(app);
    await sleep(FOCUS_SETTLE_MS);
    let out;
    try {
      out = await runOsascript(script);
    } catch (err) {
      log("verb: send failed", verbName, tool, String(err));
      return false;
    }
    const res = verbs.parseGuardedResult(out);
    if (res.sent) return true;
    log(
      "verb: not sent — frontmost mismatch",
      `expected=${app}`,
      `actual=${res.frontmost}`,
      res.error || "",
      `attempt=${attempt}`,
    );
  }
  return false;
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

// --- Dial key -----------------------------------------------------------------
// Studio never delivers dial ROTATION to plugins (left-dial rotation is a
// stock Hyper+J/L hotkey handled by the dial-hotkeys resident). The only dial
// action the plugin still serves is the Page 3 "Tool" KEY (dial.tool, mode
// "cycle"), which cycles the profile ring.

/** Route a dial.* `run` (key press). Returns true when handled. */
function handleDialPress(action, param) {
  const a = String(action || "");
  if (!a.includes("dial.tool")) return false;
  if (String(param?.mode || "") === "cycle") {
    switchProfile("next");
    log("dial.tool key: cycle next");
    return true;
  }
  const tool = toolFromContext(param);
  const app = tool ? verbs.appForTool(tool) : null;
  if (app) {
    activateApp(app);
    log("dial.tool press: activate", app);
  } else {
    log("dial.tool press: tool unknown, ignoring");
  }
  return true;
}

client.on("add", remember);
client.on("run", async (msg) => {
  const action = msg.action || msg.Action || msg.uuid || "";
  const param = msg.param || {};
  const a = String(action);
  if (a.includes(".verb")) {
    const verbName = String(param.verb || param.Verb || "");
    const actionid = msg.actionid || msg.ActionID || param.actionid;
    handleVerbAction(verbName, toolFromContext(param), actionid).catch((e) =>
      log("verb run error", String(e)),
    );
    return;
  }
  if (handleDialPress(a, param)) return;
  if (a.includes("refresh")) {
    lastKeyState.clear();
    resetCardState();
    needsEmptyFlash = true;
    await paint();
    return;
  }
  if (a.includes("agent")) {
    handleAgentPress(msg, param);
  }
});

/**
 * レーン（agent キー）押下: 既読処理（機能1a）と焦点実行（機能2）を同時に行う。
 * focusAction は最新 /status スナップショットから解決し、
 * open_url → `open <url>`、activate_app → 従来どおり、解決不能 → ツール既定アプリ。
 */
function handleAgentPress(msg, param) {
  const tool = String(param.tool || "cursor");
  const actionid = String(
    msg.actionid || msg.ActionID || param.actionid || "",
  );
  const meta = actionid ? keys.get(actionid) : undefined;
  const laneTool = meta?.tool || tool;
  const slot = meta?.slot ?? Number(param.slot || param.Slot || 0);
  // 既読は「押された時点でそのレーンにいるセッション」のみ（セッション単位）。
  const pressed = (lastAgents.get(laneTool) || []).find(
    (a) => a && Number(a.slot) === Number(slot),
  );
  if (pressed) {
    ackAt.set(sessionKey(laneTool, pressed, slot), Date.now());
  }
  const focus = lanecards.resolveFocusAction(lastAgents.get(laneTool), slot);
  if (focus?.kind === "open_url") {
    openUrl(focus.payload);
    log("agent press: open_url", `slot=${slot}`, focus.payload);
    return;
  }
  if (focus?.kind === "activate_app") {
    activateApp(focus.payload);
    log("agent press: activate", `slot=${slot}`, focus.payload);
    return;
  }
  // フォールバック: 従来のツール→アプリ前面化。
  const app = verbs.appForTool(laneTool) || "Cursor";
  activateApp(app);
  log("agent press: activate fallback", `slot=${slot}`, app);
}

const host = process.argv[2] || "127.0.0.1";
const port = process.argv[3] || "2394";
log("boot", { host, port, argv: process.argv.slice(2), paintMs: PAINT_MS });
client.connect(host, port);
setInterval(() => {
  paint().catch((e) => log("paint error", String(e)));
}, PAINT_MS);
// Pending profile switches (from the dial-hotkeys resident) are polled slowly
// and never overlap (pollPendingProfile is single-flight).
setInterval(() => {
  pollPendingProfile().catch(() => {});
}, PENDING_POLL_MS);
