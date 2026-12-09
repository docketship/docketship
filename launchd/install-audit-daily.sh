#!/usr/bin/env bash
# launchd/install-audit-daily.sh
#
# Renders com.docketship.audit-daily.plist.template into
# ~/Library/LaunchAgents and prints the launchctl commands to load it.
# This script never loads the job itself, matching
# launchd/install-t3-health.sh: loading a job is a separate, owner-run step.
#
# The job runs `docketship audit-daily --digest <issue>` at 09:00 local time
# from <main checkout>/.worktrees/picker-live, the worktree the docketship-update
# job keeps fetched and built at origin/develop.
#
# Usage: launchd/install-audit-daily.sh <owner/repo#N>
#   The argument names the digest issue. It has no default: the digest is posted to the repo you name.

set -euo pipefail

DIGEST="${1:-}"
if [ -z "$DIGEST" ]; then
  echo "usage: launchd/install-audit-daily.sh <owner/repo#N>   (the issue the daily audit digest is posted to)" >&2
  exit 2
fi
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAIN="$(git -C "$SCRIPT_DIR" worktree list --porcelain | awk 'NR==1{print $2}')"
LIVE_DIR="$MAIN/.worktrees/picker-live"

TEMPLATE="$SCRIPT_DIR/com.docketship.audit-daily.plist.template"
LABEL="com.docketship.audit-daily"
source "$SCRIPT_DIR/other-labels.sh"
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE_DIR="$(dirname "$(command -v node)")"

mkdir -p "$HOME/.claude/conductor-state" "$HOME/Library/LaunchAgents"

sed \
  -e "s#__REPO_ROOT__#$LIVE_DIR#g" \
  -e "s#__HOME__#$HOME#g" \
  -e "s#__NODE_DIR__#$NODE_DIR#g" \
  -e "s|__DIGEST__|$DIGEST|g" \
  "$TEMPLATE" > "$DEST"
chmod 600 "$DEST"

echo "Wrote $DEST"
echo
echo "This script did not load the job. To load (or reload after an edit):"
echo "  launchctl bootout gui/\$(id -u) $DEST 2>/dev/null || true"
echo "  launchctl bootstrap gui/\$(id -u) $DEST"
echo
echo "To run it once now:"
echo "  launchctl kickstart gui/\$(id -u)/$LABEL"
echo
echo "To confirm it ran:"
echo "  launchctl list | grep $LABEL"
echo "  tail -f $HOME/.claude/conductor-state/audit-daily.stdout.log"
echo "  tail -f $HOME/.claude/conductor-state/audit-daily.stderr.log"
echo
print_other_label_cleanup "$LABEL"
