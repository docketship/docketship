#!/usr/bin/env bash
# launchd/install-t3-health.sh
#
# Renders com.docketship.t3-health.plist.template into
# ~/Library/LaunchAgents and prints the launchctl commands to load it.
# This script never loads the job itself, matching
# launchd/install-tailnet-serve.sh: loading a job is a separate,
# owner-run step.
#
# __REPO_ROOT__ points at <main checkout>/.worktrees/picker-live, the same
# worktree the docketship-update job keeps fetched and pointed at origin/develop.
# t3-health.ts (launchd/t3-health.ts) runs straight off that worktree.
#
# Usage: launchd/install-t3-health.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAIN="$(git -C "$SCRIPT_DIR" worktree list --porcelain | awk 'NR==1{print $2}')"
LIVE_DIR="$MAIN/.worktrees/picker-live"

TEMPLATE="$SCRIPT_DIR/com.docketship.t3-health.plist.template"
LABEL="com.docketship.t3-health"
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
echo "  cat $HOME/.claude/conductor-state/t3-health.json"
echo "  tail -f $HOME/.claude/conductor-state/t3-health.stdout.log"
echo "  tail -f $HOME/.claude/conductor-state/t3-health.stderr.log"
echo
print_other_label_cleanup "$LABEL"
