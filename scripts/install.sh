#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PLUGIN_SRC="$ROOT/plugin/com.vibe.deck.status.ulanziPlugin"
PLUGIN_DST="$HOME/Library/Application Support/Ulanzi/UlanziDeck/Plugins/com.vibe.deck.status.ulanziPlugin"
LAUNCH_AGENT="$HOME/Library/LaunchAgents/com.vibe.deck.bridge.plist"
PORT="${VIBE_DECK_PORT:-17823}"

echo "==> Generate status + nav icons"
python3 -c "import PIL" 2>/dev/null || python3 -m pip install --user Pillow
python3 "$ROOT/scripts/generate-icons.py"

echo "==> Generate per-tool themes"
python3 "$ROOT/scripts/generate-tool-themes.py"

echo "==> Build bridge"
cd "$ROOT/bridge"
npm install
npm run build

echo "==> Install plugin deps"
cd "$PLUGIN_SRC"
npm install --omit=dev

echo "==> Wire profiles (nav + skills + themes) and install plugin"
node "$ROOT/scripts/wire-deck.mjs"

echo "==> Write LaunchAgent for bridge"
mkdir -p "$(dirname "$LAUNCH_AGENT")"
cat > "$LAUNCH_AGENT" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.vibe.deck.bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/env</string>
    <string>node</string>
    <string>$ROOT/bridge/dist/index.js</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>VIBE_DECK_PORT</key><string>$PORT</string>
    <key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>
    <key>VIBE_DECK_DEMO</key><string>0</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/vibe-deck-bridge.out.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/vibe-deck-bridge.err.log</string>
</dict>
</plist>
EOF

launchctl unload "$LAUNCH_AGENT" 2>/dev/null || true
launchctl load "$LAUNCH_AGENT" 2>/dev/null || true
launchctl kickstart -k "gui/$(id -u)/com.vibe.deck.bridge" 2>/dev/null || true

# The LaunchAgent is the only supervisor (KeepAlive). Never start a second
# bridge by hand here — it would fight the LaunchAgent for the port.
for _ in 1 2 3 4 5 6 7 8 9 10; do
  curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break
  sleep 0.5
done
if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null; then
  echo "==> Bridge OK on :$PORT"
else
  echo "==> Bridge health check failed — see ~/Library/Logs/vibe-deck-bridge.*.log"
fi

echo "==> Build dial hotkeys resident (left dial rotation = tool switch)"
DIAL_DIR="$ROOT/scripts/dial-hotkeys"
DIAL_BIN="$DIAL_DIR/vibe-deck-dial-hotkeys"
DIAL_AGENT="$HOME/Library/LaunchAgents/com.vibe.deck.dialhotkeys.plist"
if xcrun swiftc -O "$DIAL_DIR/VibeDeckDialHotkeys.swift" -o "$DIAL_BIN"; then
  cat > "$DIAL_AGENT" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.vibe.deck.dialhotkeys</string>
  <key>ProgramArguments</key>
  <array>
    <string>$DIAL_BIN</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
EOF
  launchctl unload "$DIAL_AGENT" 2>/dev/null || true
  launchctl load "$DIAL_AGENT" 2>/dev/null || true
  echo "==> Dial hotkeys LaunchAgent loaded (com.vibe.deck.dialhotkeys)"
else
  echo "==> WARNING: swiftc failed (install Xcode Command Line Tools: xcode-select --install). Left-dial tool switching will not work until then." >&2
fi

cat <<MSG

Install complete.

Next steps:
1. Quit & reopen Ulanzi Studio
2. Left dial rotation switches the tool (Claude Code -> Codex -> Cursor -> Gemini) via the
   dial-hotkeys resident installed above (the dial sends Hyper+J / Hyper+L)
3. Bottom L/R buttons switch pages (Studio stock page prev/next)
4. Accessibility + Automation: allow Ulanzi Studio

Manual: $ROOT/docs/取扱説明書.md
MSG
