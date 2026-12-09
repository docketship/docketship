#!/usr/bin/env bash
# launchd/install-picker-update.sh
#
# Renders only com.docketship.docketship-update.plist into ~/Library/LaunchAgents and
# prints the launchctl commands to load it. It keeps
# <main checkout>/.worktrees/picker-live on origin/develop, the build the hub, the agent and the worktree sweep run.
#
# Usage:
#   launchd/install-picker-update.sh           # render the job and print the launchctl commands
#   launchd/install-picker-update.sh --quiet   # render, print nothing
#
# The updater runs <main checkout>/.worktrees/picker-live/launchd/update.ts, the same
# worktree it advances (#584), so a build also updates the updater's own code. It polls every
# 15 s with PICKER_QUIET_MS 300000, so a merge waits out a 5-minute quiet period (at most
# 5 minutes from the first merge after a build) and a merge burst kickstarts the hub, agent and wall frame at most about 12 times an hour. A failed build leaves .built-sha and the running jobs untouched.
#
# This script never loads the job. Loading is a separate, owner-run step.
set -euo pipefail

QUIET=0
for arg in "$@"; do
  case "$arg" in
    --quiet) QUIET=1 ;;
    *)
      echo "usage: $0 [--quiet]" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAIN="$(git -C "$SCRIPT_DIR" worktree list --porcelain | awk 'NR==1{print $2}')"
LIVE_DIR="$MAIN/.worktrees/picker-live"

TEMPLATE="$SCRIPT_DIR/com.docketship.docketship-update.plist.template"
LABEL="com.docketship.docketship-update"
source "$SCRIPT_DIR/other-labels.sh"
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE_DIR="$(dirname "$(command -v node)")"
PNPM_DIR="$(dirname "$(command -v pnpm)")"

mkdir -p "$HOME/.claude/conductor-state" "$HOME/Library/LaunchAgents"

sed \
  -e "s#__REPO_ROOT__#$LIVE_DIR#g" \
  -e "s#__HOME__#$HOME#g" \
  -e "s#__NODE_DIR__#$NODE_DIR#g" \
  -e "s#__PNPM_DIR__#$PNPM_DIR#g" \
  "$TEMPLATE" > "$DEST"

if [ "$QUIET" = 1 ]; then
  exit 0
fi

echo "Wrote $DEST"
echo
echo "This script did not load the job. To load (or reload after an edit):"
echo "  launchctl bootout gui/\$(id -u) $DEST 2>/dev/null || true"
echo "  launchctl bootstrap gui/\$(id -u) $DEST"
echo
echo "To confirm it ran:"
echo "  launchctl list | grep $LABEL"
echo "  tail -f $HOME/.claude/conductor-state/docketship-update.stdout.log"
echo "  git -C $LIVE_DIR log -1 --format=%h && cat $LIVE_DIR/dist/.built-sha"
echo
print_other_label_cleanup "$LABEL"
