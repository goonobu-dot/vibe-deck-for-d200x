#!/usr/bin/env node
/**
 * Wire the single "Vibe Deck" profile (all four tools: Claude Code / Codex /
 * Cursor / Gemini) with the layout in scripts/layout-spec.mjs (plan.md).
 *
 * The plugin resolves every control key for the ACTIVE tool (held by the
 * bridge) and repaints it in that tool's theme, so switching tools needs no
 * profile switch / Studio relaunch. The legacy per-tool profiles (v1) are
 * rewired to the very same layout, so picking one by accident still works.
 *
 * Physical bottom buttons 0_3 / 1_3 stay on Studio stock page prev/next.
 * Dials 2_3 / 3_3 / 4_3: tool / session (Hyper combos → dial-hotkeys
 * resident → bridge → plugin) and select (↑ ↓ Return, stock).
 *
 * Sandbox testing: set VIBE_DECK_HOME to a fixture root (a directory that
 * contains "Library/Application Support/Ulanzi/UlanziDeck/…") and the script
 * writes there instead of the real $HOME.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  copyFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  PAGES,
  TOOLS,
  DECK_PROFILE,
  agentAction,
  ENCODERS,
  encoderAction,
  buildKeyAction,
  resolveDeckKeys,
  stockPageAction,
} from "./layout-spec.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

const HOME = process.env.VIBE_DECK_HOME || homedir();
if (process.env.VIBE_DECK_HOME && !existsSync(HOME)) {
  console.error(
    `VIBE_DECK_HOME points to a missing directory: ${HOME}\n` +
      "Create the fixture first (Library/Application Support/Ulanzi/UlanziDeck/ProfilesV2/…) or unset VIBE_DECK_HOME.",
  );
  process.exit(1);
}

const ULANZI = join(HOME, "Library/Application Support/Ulanzi/UlanziDeck");
const PROFILES = join(ULANZI, "ProfilesV2");
const PLUGIN_SRC = join(ROOT, "plugin/com.vibe.deck.status.ulanziPlugin");
const PLUGIN_DST = join(
  ULANZI,
  "Plugins/com.vibe.deck.status.ulanziPlugin",
);
const PROFILE_RING_PATH = join(PLUGIN_DST, "profile-ring.json"); // v1 leftover
const PLUGIN_THEMES = join(PLUGIN_DST, "themes");
const PAGE_PLUGIN_IMAGES = join(
  ULANZI,
  "System/Plugins/com.ulanzi.deck.page/Images",
);
const SETTING_PATH = join(ULANZI, "config/setting.json");
const THEMES = join(ROOT, "assets/themes");

/** Default theme for the profile's static icons (the plugin repaints them). */
const DECK_THEME = "claude";

/**
 * Profiles this script wires (all to the SAME layout). The deck profile is
 * cloned from a proven D200X profile the first time (fresh UUIDs).
 * Legacy v1 per-tool profiles keep their badge so they stay recognizable.
 */
const AI = {
  [DECK_PROFILE]: {
    badge: DECK_THEME,
    cloneFrom: ["Vibe · Claude Code", "Codex_D200X", "Vibe · Cursor", "Vibe · Gemini"],
  },
  ...Object.fromEntries(
    Object.values(TOOLS).map((t) => [t.legacyProfile, { badge: t.theme }]),
  ),
};

function readJson(p) {
  return JSON.parse(readFileSync(p, "utf8"));
}

/** Atomic: temp file + rename, so Studio never reads a half-written manifest. */
function writeFileAtomic(p, data) {
  const tmp = `${p}.vibe-tmp-${process.pid}`;
  writeFileSync(tmp, data);
  renameSync(tmp, p);
}

function writeJson(p, obj) {
  writeFileAtomic(p, JSON.stringify(obj, null, 2) + "\n");
}

/** Copy the themed icon into the page Images dir; empty icon when missing. */
function themeIcon(theme, id, pageImagesDir) {
  if (!id) return { abs: "", rel: "" }; // icon-less specs (e.g. background)
  const src = join(THEMES, theme, `${id}.png`);
  if (!existsSync(src)) {
    console.warn(`warn: missing theme icon ${theme}/${id}.png`);
    return { abs: "", rel: "" };
  }
  mkdirSync(pageImagesDir, { recursive: true });
  const name = `theme_${theme}_${id}.png`;
  const dest = join(pageImagesDir, name);
  copyFileSync(src, dest);
  return { abs: dest, rel: `Images/${name}` };
}

function ensurePageIcon(pageDir, fileName) {
  const src = join(PAGE_PLUGIN_IMAGES, fileName);
  const dest = join(pageDir, "Images", fileName);
  if (!existsSync(src)) return { abs: "", rel: "" };
  mkdirSync(join(pageDir, "Images"), { recursive: true });
  copyFileSync(src, dest);
  return { abs: dest, rel: `Images/${fileName}` };
}

/**
 * Legacy/custom bottom-control detector. The unified vibe dial actions
 * (com.vibe.deck.status.dial.*) are part of the new layout and must be KEPT —
 * everything else vibe/nav-custom on the bottom row gets stripped.
 */
function isCustomBottomAction(action) {
  const id = String(action?.Action || "");
  const path = String(action?.ActionParam?.Path || "");
  if (id.startsWith("com.vibe.deck.status.dial.")) return false;
  return (
    id.includes("vibe.deck") ||
    id.includes("page.switch") ||
    id.includes("page.dial") ||
    id.includes("profile.") ||
    path.includes("VibeProfilePrev") ||
    path.includes("VibeProfileNext") ||
    path.includes("switch-profile")
  );
}

/** Restore bottom keys to stock page prev/next; strip stale custom dial nav. */
function restoreStandardBottomControls(page, pageDir) {
  const keypad = page.Controllers?.find((c) => c.Type === "Keypad");
  const encoder = page.Controllers?.find((c) => c.Type === "Encoder");
  if (!keypad) return;
  keypad.Actions = keypad.Actions || {};

  const prevIcon = ensurePageIcon(pageDir, "btn_previousPage.png");
  const nextIcon = ensurePageIcon(pageDir, "btn_nextPage.png");
  // Match stock Ulanzi labels (as on AI Solutions / factory page keys).
  keypad.Actions["0_3"] = stockPageAction(
    "com.ulanzi.ulanzideck.page.prev",
    "上一页",
    prevIcon,
  );
  keypad.Actions["1_3"] = stockPageAction(
    "com.ulanzi.ulanzideck.page.next",
    "下一页",
    nextIcon,
  );

  if (!encoder) return;
  encoder.Actions = encoder.Actions || {};
  for (const key of ["2_3", "3_3", "4_3"]) {
    if (isCustomBottomAction(encoder.Actions[key])) {
      delete encoder.Actions[key];
    }
  }
}

/** Wire the three dials (scroll / session / autonomy) as stock hotkeys. */
function wireDials(page) {
  const encoder = page.Controllers?.find((c) => c.Type === "Encoder");
  if (!encoder) return;
  encoder.Actions = encoder.Actions || {};
  for (const key of Object.keys(ENCODERS)) {
    encoder.Actions[key] = encoderAction(key);
  }
}

/** Build one unified page manifest (agent lane + spec keys) from scratch. */
function buildUnifiedPage(profileDir, pageId, pageIndex) {
  const pageDir = join(profileDir, "Profiles", pageId);
  const images = join(pageDir, "Images");
  mkdirSync(images, { recursive: true });

  const actions = {};
  // Agent lane — top row y=0 on every page.
  for (let x = 0; x < 5; x++) {
    actions[`${x}_0`] = agentAction(x + 1);
  }
  for (const [key, spec] of Object.entries(resolveDeckKeys(pageIndex))) {
    const iconId = spec.type === "toolCycle" ? "badge" : spec.icon;
    actions[key] = buildKeyAction(spec, themeIcon(DECK_THEME, iconId, images));
  }

  const page = {
    Controllers: [
      { Actions: {}, Type: "Encoder" },
      { Actions: actions, Type: "Keypad" },
    ],
    Icon: "",
    Name: PAGES[pageIndex].name,
  };
  writeJson(join(pageDir, "manifest.json"), page);
}

/**
 * Profiles with fewer than PAGES.length pages get empty pages appended until
 * the count matches the layout spec. Existing page UUIDs are never touched
 * (idempotent: a second run appends nothing).
 */
function ensurePageCount(rootManifest, profileDir) {
  const pages = rootManifest.Pages.Pages;
  while (pages.length < PAGES.length) {
    const id = randomUUID();
    const pageDir = join(profileDir, "Profiles", id);
    mkdirSync(join(pageDir, "Images"), { recursive: true });
    const page = {
      Controllers: [
        { Actions: {}, Type: "Encoder" },
        { Actions: {}, Type: "Keypad" },
      ],
      Icon: "",
      Name: PAGES[pages.length].name,
    };
    writeJson(join(pageDir, "manifest.json"), page);
    pages.push(id);
  }
  rootManifest.Pages.Pages = pages;
  return pages;
}

function stripTitles(page) {
  for (const c of page.Controllers || []) {
    for (const action of Object.values(c.Actions || {})) {
      if (!action.ViewParam?.[0]) continue;
      // Keep titles empty when an icon is present (icon has English label).
      const hasIcon = action.ViewParam[0].Icon || action.ViewParam[0].IconRel;
      const isAgent = String(action.Action || "").includes("status.agent");
      if (hasIcon || isAgent) {
        action.LinkedTitle = false;
        action.ViewParam[0].Text = "";
      }
    }
  }
}

/** Profile names this script is allowed to touch (the AI map + the legacy name it renames). */
const TOUCHABLE_NAMES = new Set([...Object.keys(AI), "Vibe · Claude"]);

/**
 * Before anything is written: copy every manifest of every profile this
 * script may modify (root + all pages) and setting.json to
 *   <UlanziDeck>/vibe-deck-backups/<timestamp>/…
 * Returns the backup directory (or null when there was nothing to save).
 */
function backupTargets() {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = join(ULANZI, "vibe-deck-backups", stamp);
  let copied = 0;
  const save = (file, rel) => {
    if (!existsSync(file)) return;
    const to = join(dest, rel);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(file, to);
    copied += 1;
  };
  for (const dir of readdirSync(PROFILES)) {
    if (!dir.endsWith(".ulanziProfile")) continue;
    const rootPath = join(PROFILES, dir, "manifest.json");
    if (!existsSync(rootPath)) continue;
    let root;
    try {
      root = readJson(rootPath);
    } catch {
      continue;
    }
    if (!TOUCHABLE_NAMES.has(root?.Name)) continue;
    save(rootPath, join("ProfilesV2", dir, "manifest.json"));
    for (const pid of root.Pages?.Pages || []) {
      save(
        join(PROFILES, dir, "Profiles", pid, "manifest.json"),
        join("ProfilesV2", dir, "Profiles", pid, "manifest.json"),
      );
    }
  }
  save(SETTING_PATH, join("config", "setting.json"));
  if (!copied) return null;
  console.log(`backup (${copied} files) -> ${dest}`);
  return dest;
}

function listProfiles() {
  const out = [];
  for (const dir of readdirSync(PROFILES)) {
    if (!dir.endsWith(".ulanziProfile")) continue;
    const rootPath = join(PROFILES, dir, "manifest.json");
    if (!existsSync(rootPath)) continue;
    const root = readJson(rootPath);
    if (!root?.Name) continue;
    out.push({
      name: root.Name,
      uuid: dir.replace(/\.ulanziProfile$/, ""),
      dir: join(PROFILES, dir),
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name, "ja"));
  return out;
}

/**
 * Create AI profiles that do not exist yet by duplicating a working one
 * (AI[name].cloneFrom): new profile UUID (folder name), new page UUIDs
 * (folders + manifest), new Name. Idempotent — an existing profile of that
 * name is never touched, so a second run creates nothing.
 */
function ensureClonedProfiles() {
  for (const [name, ai] of Object.entries(AI)) {
    if (!ai.cloneFrom) continue;
    const have = listProfiles();
    if (have.some((p) => p.name === name)) continue;
    const sources = [].concat(ai.cloneFrom);
    const src = sources.map((n) => have.find((p) => p.name === n)).find(Boolean);
    if (!src) {
      console.warn(
        `warn: cannot create "${name}": none of ${sources.join(", ")} found — import presets/${name} in Ulanzi Studio`,
      );
      continue;
    }
    const uuid = randomUUID();
    const dst = join(PROFILES, `${uuid}.ulanziProfile`);
    cpSync(src.dir, dst, { recursive: true });
    const rootPath = join(dst, "manifest.json");
    const root = readJson(rootPath);
    const map = new Map();
    const freshPages = (root.Pages?.Pages || []).map((old) => {
      const id = randomUUID();
      map.set(old, id);
      const oldDir = join(dst, "Profiles", old);
      if (existsSync(oldDir)) renameSync(oldDir, join(dst, "Profiles", id));
      return id;
    });
    root.Name = name;
    root.Pages = {
      ...root.Pages,
      Pages: freshPages,
      Current: map.get(root.Pages?.Current) || freshPages[0],
    };
    writeJson(rootPath, root);
    console.log(`created profile "${name}" from "${src.name}" -> ${uuid}`);
  }
}

/** Make the deck profile Studio's current one (read at Studio boot). */
function selectDeckProfile() {
  if (existsSync(SETTING_PATH)) {
    const setting = readJson(SETTING_PATH);
    if (setting.CurrentProfile !== DECK_PROFILE) {
      setting.CurrentProfile = DECK_PROFILE;
      writeFileAtomic(SETTING_PATH, JSON.stringify(setting, null, "\t") + "\n");
    }
  }
  const srcPath = join(ULANZI, "config/setting_source.json");
  if (existsSync(srcPath)) {
    try {
      const src = readJson(srcPath);
      let changed = false;
      for (const d of src.Devices || []) {
        if ((d.DeviceType === "D200X" || "CurrentProfile" in d) && d.CurrentProfile !== DECK_PROFILE) {
          d.CurrentProfile = DECK_PROFILE;
          changed = true;
        }
      }
      if (changed) writeFileAtomic(srcPath, JSON.stringify(src));
    } catch (err) {
      console.warn("warn: setting_source.json not updated:", String(err));
    }
  }
  console.log("current profile ->", DECK_PROFILE);
}

function main() {
  if (!existsSync(PROFILES)) {
    console.error(
      `ProfilesV2 not found: ${PROFILES}\n` +
        "Nothing to wire — check VIBE_DECK_HOME / Ulanzi Studio installation.",
    );
    process.exit(1);
  }

  backupTargets();

  mkdirSync(dirname(PLUGIN_DST), { recursive: true });
  cpSync(PLUGIN_SRC, PLUGIN_DST, { recursive: true });
  console.log("plugin ->", PLUGIN_DST);

  // The plugin paints every key in the active tool's theme at runtime.
  cpSync(THEMES, PLUGIN_THEMES, { recursive: true });
  console.log("themes ->", PLUGIN_THEMES);
  // v1 profile ring is obsolete (tools switch in place now).
  rmSync(PROFILE_RING_PATH, { force: true });

  // Refresh names first so wiring below sees the final names.
  for (const dir of readdirSync(PROFILES)
    .filter((d) => d.endsWith(".ulanziProfile"))
    .map((d) => join(PROFILES, d))) {
    const rootPath = join(dir, "manifest.json");
    if (!existsSync(rootPath)) continue;
    const root = readJson(rootPath);
    if (root.Name === "Vibe · Claude") {
      root.Name = "Vibe · Claude Code";
      writeJson(rootPath, root);
      console.log("renamed ->", root.Name);
    }
  }

  ensureClonedProfiles();

  const wired = new Set();
  for (const me of listProfiles()) {
    const dir = me.dir;
    const rootPath = join(dir, "manifest.json");
    const root = readJson(rootPath);
    const ai = AI[me.name];
    // Never touch profiles that are not in the AI map (other people's layouts).
    if (!ai) continue;

    {
      ensurePageCount(root, dir);
      writeJson(rootPath, root);
      const pageIds = root.Pages?.Pages || [];
      if (pageIds.length < PAGES.length) {
        console.warn(`warn: ${me.name} still has ${pageIds.length} pages — skipped`);
        continue;
      }
      for (let i = 0; i < PAGES.length; i++) {
        buildUnifiedPage(dir, pageIds[i], i);
      }
      console.log(`unified layout -> ${me.name}`);

      const badge = join(THEMES, ai.badge, "badge.png");
      if (existsSync(badge)) {
        const iconName = `Vibe_${ai.badge}_badge.png`;
        copyFileSync(badge, join(dir, iconName));
        root.Icon = iconName;
        writeJson(rootPath, root);
      }
      wired.add(me.name);
    }

    // AI profiles only: bottom hardware back to stock, plus the dials.
    for (const pid of root.Pages?.Pages || []) {
      const pageDir = join(dir, "Profiles", pid);
      const pagePath = join(pageDir, "manifest.json");
      if (!existsSync(pagePath)) continue;
      const page = readJson(pagePath);
      restoreStandardBottomControls(page, pageDir);
      wireDials(page);
      stripTitles(page);
      writeJson(pagePath, page);
    }
    console.log("restored bottom controls:", me.name);
  }

  if (!wired.has(DECK_PROFILE)) {
    console.warn(`warn: "${DECK_PROFILE}" was not wired — import presets/${DECK_PROFILE} first`);
  } else {
    selectDeckProfile();
  }

  console.log(
    `\nDone. Restart Ulanzi Studio once. Profile "${DECK_PROFILE}": y0=agents / P1 watch / P2 control / P3 skills / P4 system / P5 commands; dials=tool·session·select.`,
  );
}

main();
