#!/usr/bin/env bash
# Claude Code hook → Vibe Deck bridge. $1 = needs_input | done.
# Reads the hook JSON on stdin and forwards session_id; never blocks Claude Code.
# needs_input is forwarded only for real approval/question notifications
# (notification_type permission_prompt / elicitation_dialog, or a message that
# mentions permission / 許可). Other Notification kinds (idle_prompt etc.) are
# not approvals and must not paint the lane orange. done is always forwarded.
STATE="${1:-needs_input}"
PORT="${VIBE_DECK_PORT:-17823}"
SID="$(/usr/bin/python3 -c '
import sys, json
state = sys.argv[1]
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(0)
if not isinstance(d, dict):
    sys.exit(0)
import re
sid = str(d.get("session_id", ""))
if not re.fullmatch(r"[A-Za-z0-9-]{1,128}", sid):
    sys.exit(0)
if state == "needs_input":
    kind = str(d.get("notification_type", ""))
    msg = str(d.get("message", "")).lower()
    ok = kind in ("permission_prompt", "elicitation_dialog") or "permission" in msg or "許可" in msg
    if not ok:
        sys.exit(0)
print(sid)
' "$STATE" 2>/dev/null)"
[ -n "$SID" ] || exit 0
/usr/bin/curl -s --max-time 1 -X POST -H "X-Vibe-Deck: 1" "http://127.0.0.1:${PORT}/event?tool=claude&state=${STATE}&session=${SID}" >/dev/null 2>&1 || true
exit 0
