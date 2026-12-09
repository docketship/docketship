#!/usr/bin/env bash
# launchd/install-t3-debug-launcher.sh
#
# Builds ~/Applications/T3 Debug.app, a launcher that starts T3 Code with
# --remote-debugging-port=9333. It never opens the app, matching
# install-t3-debug-port.sh: starting T3 is a separate, owner-run step.
#
# Story #248: `readT3Theme` (src/t3/read-theme.ts) reads the T3 window list
# from http://127.0.0.1:9333/json/list. A T3 started from its own Dock icon
# carries no --remote-debugging-port, and the packaged app ignores
# T3CODE_DESKTOP_REMOTE_DEBUGGING_PORT (pingdotgg/t3code#17342 was closed
# unmerged), so the page cannot read T3's theme. Opening T3 through this
# launcher passes the flag. Open no longer needs it (PICKER-58).
#
# T3_APP_NAME names the app to launch (default: T3 Code (Nightly)), the same
# variable the Open button reads.
#
# Usage: launchd/install-t3-debug-launcher.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_NAME="${T3_APP_NAME:-T3 Code (Nightly)}"
PORT=9333
BUNDLE="$HOME/Applications/T3 Debug.app"

mkdir -p "$BUNDLE/Contents/MacOS"
cp "$SCRIPT_DIR/t3-debug-launcher.Info.plist.template" "$BUNDLE/Contents/Info.plist"
chmod 644 "$BUNDLE/Contents/Info.plist"

LAUNCHER="$(cat "$SCRIPT_DIR/t3-debug-launcher.sh.template")"
LAUNCHER="${LAUNCHER//__T3_APP_NAME__/$APP_NAME}"
LAUNCHER="${LAUNCHER//__PORT__/$PORT}"
printf '%s\n' "$LAUNCHER" > "$BUNDLE/Contents/MacOS/t3-debug"
chmod 755 "$BUNDLE/Contents/MacOS/t3-debug"

echo "Wrote $BUNDLE (launches \"$APP_NAME\" with --remote-debugging-port=$PORT)"
echo
echo "This script did not open it. Quit $APP_NAME first (a running T3 keeps its old flags), then:"
echo "  open \"$BUNDLE\""
echo "  curl -s http://127.0.0.1:$PORT/json/list"
echo
echo "To keep the flag across relaunches, drag T3 Debug.app into the Dock and use it in place of the stock T3 icon."
