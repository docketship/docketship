#!/usr/bin/env bash
# launchd/install-frame.sh
#
# Renders com.docketship.docketship-frame.plist.template into
# ~/Library/LaunchAgents and prints the launchctl commands to load it.
# This script never loads the job itself, matching launchd/install-t3-health.sh:
# loading a job is a separate, owner-run step.
#
# FRAME-3 (#1469): the job runs `dist/cli.js frame` (src/frame/serve.ts), the
# read-only LAN listener the wall frame opens. KeepAlive restarts it after a
# kill. The listener polls the hub and serves /, /assets/*,
# /frame.json and /probe on 0.0.0.0:8975, GET and HEAD only, plus POST /autostart.
# FRAME-13 (#1727): that POST needs a token. This script writes a random one once
# to ~/.config/docketship/frame-token (mode 600, kept on re-run), the job passes
# the path as --token-file (the plist holds the path, never the token), and the
# script prints the kiosk URL ending /?k=<token>.
#
# __REPO_ROOT__ points at <main checkout>/.worktrees/picker-live, the same
# worktree the docketship-update job keeps built from origin/develop.
#
# Usage: launchd/install-frame.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAIN="$(git -C "$SCRIPT_DIR" worktree list --porcelain | awk 'NR==1{print $2}')"
LIVE_DIR="$MAIN/.worktrees/picker-live"

TEMPLATE="$SCRIPT_DIR/com.docketship.docketship-frame.plist.template"
LABEL="com.docketship.docketship-frame"
source "$SCRIPT_DIR/other-labels.sh"
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE_DIR="$(dirname "$(command -v node)")"

TOKEN_FILE="$HOME/.config/docketship/frame-token"
mkdir -p "$(dirname "$TOKEN_FILE")"
if [ ! -s "$TOKEN_FILE" ]; then
  (umask 077 && openssl rand -hex 24 > "$TOKEN_FILE")
fi
chmod 600 "$TOKEN_FILE"
TOKEN="$(tr -d '[:space:]' < "$TOKEN_FILE")"
HOST="$( (scutil --get LocalHostName 2>/dev/null || hostname -s) | head -n1)"

mkdir -p "$HOME/.claude/conductor-state" "$HOME/Library/LaunchAgents"

sed \
  -e "s#__REPO_ROOT__#$LIVE_DIR#g" \
  -e "s#__HOME__#$HOME#g" \
  -e "s#__TOKEN_FILE__#$TOKEN_FILE#g" \
  -e "s#__NODE_DIR__#$NODE_DIR#g" \
  "$TEMPLATE" > "$DEST"
chmod 600 "$DEST"

echo "Wrote $DEST"
echo "Kiosk URL (its token works for the first load only: the frame sets a cookie and redirects to /; keep it off shared screens): http://$HOST.local:8975/?k=$TOKEN"
echo
echo "Run this once first, so the live worktree and its build exist:"
echo "  node $MAIN/launchd/update.ts"
echo
echo "This script did not load the job. To load (or reload after an edit):"
echo "  launchctl bootout gui/\$(id -u) $DEST 2>/dev/null || true"
echo "  launchctl bootstrap gui/\$(id -u) $DEST"
echo
echo "To confirm it ran, and that KeepAlive restarts it:"
echo "  launchctl print gui/\$(id -u)/$LABEL | grep -E 'state|pid'"
echo "  kill \$(launchctl print gui/\$(id -u)/$LABEL | awk '/pid =/{print \$3}')   # a new pid appears within 10 s"
echo "  curl -s http://127.0.0.1:8975/frame.json | head -c 200"
echo "  tail -f $HOME/.claude/conductor-state/docketship-frame.stdout.log"
echo "  tail -f $HOME/.claude/conductor-state/docketship-frame.stderr.log"
echo
print_other_label_cleanup "$LABEL"
