#!/usr/bin/env bash
# launchd/install-tailnet-serve.sh
#
# Renders com.docketship.tailnet-serve.plist.template into
# ~/Library/LaunchAgents and prints the launchctl commands to load it.
# This script never loads the job itself: loading a job is a separate,
# owner-run step.
#
# __REPO_ROOT__ points at <main checkout>/.worktrees/picker-live, the same
# worktree PICKER-21's docketship-update job keeps fetched and pointed at
# origin/develop. tailnet-serve.ts (launchd/tailnet-serve.ts) runs straight off
# that worktree so this job always executes current develop code without a
# second updater job of its own.
#
# Usage: launchd/install-tailnet-serve.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAIN="$(git -C "$SCRIPT_DIR" worktree list --porcelain | awk 'NR==1{print $2}')"
LIVE_DIR="$MAIN/.worktrees/picker-live"

TEMPLATE="$SCRIPT_DIR/com.docketship.tailnet-serve.plist.template"
LABEL="com.docketship.tailnet-serve"
source "$SCRIPT_DIR/other-labels.sh"
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE_DIR="$(dirname "$(command -v node)")"

mkdir -p "$HOME/.claude/conductor-state" "$HOME/Library/LaunchAgents"

sed \
  -e "s#__REPO_ROOT__#$LIVE_DIR#g" \
  -e "s#__HOME__#$HOME#g" \
  -e "s#__NODE_DIR__#$NODE_DIR#g" \
  "$TEMPLATE" > "$DEST"
chmod 600 "$DEST"

HOST="$(tailscale status --json 2>/dev/null | node -e '
  let data = "";
  process.stdin.on("data", (chunk) => { data += chunk; });
  process.stdin.on("end", () => {
    const parsed = JSON.parse(data);
    const dnsName = parsed.Self && parsed.Self.DNSName;
    if (dnsName) {
      process.stdout.write(dnsName.endsWith(".") ? dnsName.slice(0, -1) : dnsName);
    }
  });
' || true)"

echo "Wrote $DEST"
echo
echo "Run this once first, so the live worktree and its checkout exist:"
echo "  node $MAIN/launchd/update.ts"
echo
echo "This script did not load the job. To load (or reload after an edit):"
echo "  launchctl bootout gui/\$(id -u) $DEST 2>/dev/null || true"
echo "  launchctl bootstrap gui/\$(id -u) $DEST"
echo
echo "To confirm it ran:"
echo "  launchctl list | grep $LABEL"
echo "  tail -f $HOME/.claude/conductor-state/tailnet-serve.stdout.log"
echo "  tail -f $HOME/.claude/conductor-state/tailnet-serve.stderr.log"
echo
if [ -n "$HOST" ]; then
  echo "Add this line to ~/.zshenv for terminal shells (GUI apps get it from launchctl setenv instead):"
  echo "  export __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=$HOST"
else
  echo "Could not read this Mac's tailnet DNS name (tailscale status --json). Run 'tailscale status --json' yourself and add:"
  echo "  export __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=<DNSName without the trailing dot>"
  echo "to ~/.zshenv for terminal shells."
fi
echo
print_other_label_cleanup "$LABEL"
