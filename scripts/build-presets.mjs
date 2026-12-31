#!/usr/bin/env node
/**
 * Build repo-bundled preset profiles (presets/<profile name>/) from the SAME
 * unified layout spec as wire-deck.mjs (scripts/layout-spec.mjs, per plan.md).
 *
 * A preset is an importable D200X profile folder: manifest.json + one folder
 * per page with its own manifest.json and Images/. Icons are referenced via
 * IconRel only (absolute paths are machine-specific and resolved on import).
 */
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  PAGES,
  ENCODERS,
  TOOLS,
  DECK_PROFILE,
  agentAction,
  encoderAction,
  buildKeyAction,
  resolveDeckKeys,
  stockPageAction,
} from "./layout-spec.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const THEMES = join(ROOT, "assets/themes");
const OUT_ROOT = join(ROOT, "presets");

function writeJson(p, obj) {
  writeFileSync(p, JSON.stringify(obj, null, 2) + "\n");
}

/** Copy a theme icon into the page Images dir; IconRel only (portable). */
function presetIcon(theme, id, imagesDir) {
  if (!id) return { abs: "", rel: "" }; // icon-less specs (e.g. background)
  const src = join(THEMES, theme, `${id}.png`);
  if (!existsSync(src)) {
    console.warn(`warn: missing theme icon ${theme}/${id}.png`);
    return { abs: "", rel: "" };
  }
  mkdirSync(imagesDir, { recursive: true });
  const name = `theme_${theme}_${id}.png`;
  cpSync(src, join(imagesDir, name));
  return { abs: "", rel: `Images/${name}` };
}

function buildPage(base, pageId, pageIndex, theme) {
  const pageDir = join(base, "Profiles", pageId);
  const images = join(pageDir, "Images");
  mkdirSync(images, { recursive: true });

  const actions = {};
  for (let x = 0; x < 5; x++) {
    actions[`${x}_0`] = agentAction(x + 1);
  }
  for (const [key, spec] of Object.entries(resolveDeckKeys(pageIndex))) {
    const iconId = spec.type === "toolCycle" ? "badge" : spec.icon;
    actions[key] = buildKeyAction(spec, presetIcon(theme, iconId, images));
  }
  // Physical bottom buttons: Studio stock page prev/next (icons resolved by
  // Studio's own page plugin after import).
  actions["0_3"] = stockPageAction("com.ulanzi.ulanzideck.page.prev", "上一页");
  actions["1_3"] = stockPageAction("com.ulanzi.ulanzideck.page.next", "下一页");

  const encoders = {};
  for (const key of Object.keys(ENCODERS)) {
    encoders[key] = encoderAction(key);
  }

  writeJson(join(pageDir, "manifest.json"), {
    Controllers: [
      { Actions: encoders, Type: "Encoder" },
      { Actions: actions, Type: "Keypad" },
    ],
    Icon: "",
    Name: PAGES[pageIndex].name,
  });
}

/** The single deck preset (icons start in the Claude theme; the plugin
 * repaints them for whichever tool is active). */
function buildPreset() {
  const theme = TOOLS.claude.theme;
  const base = join(OUT_ROOT, DECK_PROFILE);
  rmSync(base, { recursive: true, force: true });
  const pageIds = PAGES.map(() => randomUUID());

  for (let i = 0; i < PAGES.length; i++) {
    buildPage(base, pageIds[i], i, theme);
  }

  const badge = join(THEMES, theme, "badge.png");
  const iconName = "Vibe_deck_badge.png";
  if (existsSync(badge)) cpSync(badge, join(base, iconName));

  writeJson(join(base, "manifest.json"), {
    Device: { Model: "D200X", UUID: "" },
    Icon: existsSync(badge) ? iconName : "",
    Name: DECK_PROFILE,
    Version: "2.0",
    Pages: { Current: pageIds[0], Pages: pageIds },
  });

  writeFileSync(
    join(base, "README.txt"),
    "Import this folder as a D200X profile in Ulanzi Studio, or run scripts/install.sh\n" +
      "One profile for Claude Code / Codex / Cursor / Gemini — turn the left dial to switch tools.\n" +
      "Layout (plan.md): y0 agents / P1 watch / P2 control / P3 skills / P4 system / P5 commands; dials tool·session·select\n",
  );

  console.log("built preset", DECK_PROFILE, "->", base);
}

mkdirSync(OUT_ROOT, { recursive: true });
// The per-tool presets of v1 are superseded by the single deck profile.
for (const def of Object.values(TOOLS)) {
  rmSync(join(OUT_ROOT, def.legacyProfile), { recursive: true, force: true });
}
buildPreset();
console.log("done");
