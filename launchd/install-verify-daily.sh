#!/usr/bin/env bash
# launchd/install-verify-daily.sh
#
# Renders com.docketship.verify-daily.plist.template into
# ~/Library/LaunchAgents and prints the launchctl commands to load it.
# This script never loads the job itself, matching
# launchd/install-audit-daily.sh: loading a job is a separate, owner-run step.
#
# The job runs `docketship verify-daily` (every registry repo that tracks a
# GitHub repo; a regression issue it files has no parent epic) at
# 08:30 local time from <main checkout>/.worktrees/picker-live, the worktree
# the docketship-update job keeps fetched and built at origin/develop. Install it
# on the machine that runs audit-daily: audit-daily (09:00) reads the record
# verify-daily writes and reports "mapped features failing on develop" as
# unavailable once that record is older than 36 hours.
#
# Usage: launchd/install-verify-daily.sh [--dry-run]
#   --dry-run prints the plist path, the schedule and the command, and writes nothing.

set -euo pipefail

HOUR=8
MINUTE=30

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    *) echo "usage: $0 [--dry-run]" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAIN="$(git -C "$SCRIPT_DIR" worktree list --porcelain | awk 'NR==1{print $2}')"
LIVE_DIR="$MAIN/.worktrees/picker-live"

TEMPLATE="$SCRIPT_DIR/com.docketship.verify-daily.plist.template"
LABEL="com.docketship.verify-daily"
source "$SCRIPT_DIR/other-labels.sh"
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE_DIR="$(dirname "$(command -v node)")"

if [ "$DRY_RUN" = 1 ]; then
  printf 'Would write %s\n' "$DEST"
  printf 'Schedule: daily at %02d:%02d local time\n' "$HOUR" "$MINUTE"
  printf 'Command: %s/node %s/dist/cli.js verify-daily\n' "$NODE_DIR" "$LIVE_DIR"
  exit 0
fi

mkdir -p "$HOME/.claude/conductor-state" "$HOME/Library/LaunchAgents"

sed \
  -e "s#__REPO_ROOT__#$LIVE_DIR#g" \
  -e "s#__HOME__#$HOME#g" \
  -e "s#__NODE_DIR__#$NODE_DIR#g" \
  -e "s|__HOUR__|$HOUR|g" \
  -e "s|__MINUTE__|$MINUTE|g" \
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
echo "  tail -f $HOME/.claude/conductor-state/verify-daily.stdout.log"
echo "  tail -f $HOME/.claude/conductor-state/verify-daily.stderr.log"
echo
print_other_label_cleanup "$LABEL"
