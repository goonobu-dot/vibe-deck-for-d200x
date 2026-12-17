#!/usr/bin/env bash
# Restart the bridge. The LaunchAgent (com.vibe.deck.bridge, installed by
# install.sh) is the ONLY supervisor of the real bridge — this script just
# rebuilds and kickstarts it. Starting a second copy by hand would fight the
# LaunchAgent for the port (EADDRINUSE crash loop).
#
# Demo mode is opt-in only:  VIBE_DECK_DEMO=1 scripts/start-bridge.sh
# It runs a foreground demo bridge on a SEPARATE port (default 17824) and never
# touches the LaunchAgent's bridge.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="com.vibe.deck.bridge"

cd "$ROOT/bridge"
npm run build >/dev/null

if [[ "${VIBE_DECK_DEMO:-0}" == "1" ]]; then
  DEMO_PORT="${VIBE_DECK_DEMO_PORT:-17824}"
  echo "demo bridge on http://127.0.0.1:${DEMO_PORT} (Ctrl-C to stop; the real bridge is untouched)"
  exec env VIBE_DECK_DEMO=1 VIBE_DECK_PORT="$DEMO_PORT" node "$ROOT/bridge/dist/index.js"
fi

PORT="${VIBE_DECK_PORT:-17823}"
if ! launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
  echo "LaunchAgent $LABEL is not loaded. Run scripts/install.sh first." >&2
  exit 1
fi
launchctl kickstart -k "gui/$(id -u)/$LABEL"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    echo "bridge OK on :${PORT}"
    exit 0
  fi
  sleep 0.5
done
echo "bridge did not answer on :${PORT}; see ~/Library/Logs/vibe-deck-bridge.err.log" >&2
exit 1
