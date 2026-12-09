#!/usr/bin/env bash
# launchd/install-agent.sh
#
# #2061: renders com.docketship.docketship-agent.plist.template into ~/Library/LaunchAgents and prints the
# launchctl commands to load it. Never loads the job. The job runs `dist/cli.js agent run --hub <url>` from
# <main checkout>/.worktrees/picker-live (see install-hub.sh).
#
# Usage: launchd/install-agent.sh <hub url>        (or DOCKETSHIP_HUB_URL=<hub url> launchd/install-agent.sh)
#   <hub url> is http://127.0.0.1:8977 on the hub's own machine, or the hub's tailnet URL elsewhere
#   (https://<host>.<tailnet>.ts.net:8977/).
#
# Tokens: DOCKETSHIP_HUB_TOKEN must already be in ~/.config/docketship/env (install-hub.sh writes it; copy the line to
# another machine's file). DOCKETSHIP_TOKEN, the T3 session token the agent's T3 client uses, must be a line of that file too
# (mint one with `t3 auth session issue --ttl 90d --label docketship-agent --token-only`). The agent reads both from the
# file, so the plist carries no secret. No token is printed.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HUB_URL="${1:-${DOCKETSHIP_HUB_URL:-}}"
ENV_FILE="$HOME/.config/docketship/env"

file_value() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n -E "s/^[[:space:]]*(export[[:space:]]+)?$1=(.*)\$/\\2/p" "$ENV_FILE" | tail -n 1 | sed -E 's/[[:space:]]+$//'
}

if [ -z "$HUB_URL" ]; then
  echo "No hub url. Pass it: launchd/install-agent.sh <hub url>  (or set DOCKETSHIP_HUB_URL)" >&2
  exit 1
fi
if [ -z "$(file_value DOCKETSHIP_HUB_TOKEN)" ]; then
  echo "DOCKETSHIP_HUB_TOKEN is not in $ENV_FILE. Run launchd/install-hub.sh on the hub's machine and copy that line here." >&2
  exit 1
fi
if [ -z "$(file_value DOCKETSHIP_TOKEN)" ]; then
  echo "DOCKETSHIP_TOKEN (the T3 session token) is not in $ENV_FILE." >&2
  echo "Mint one: t3 auth session issue --ttl 90d --label docketship-agent --token-only, then add DOCKETSHIP_TOKEN=<token> to that file." >&2
  exit 1
fi

MAIN="$(git -C "$SCRIPT_DIR" worktree list --porcelain | awk 'NR==1{print $2}')"
LIVE_DIR="$MAIN/.worktrees/picker-live"
TEMPLATE="$SCRIPT_DIR/com.docketship.docketship-agent.plist.template"
LABEL="com.docketship.docketship-agent"
source "$SCRIPT_DIR/other-labels.sh"
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE_DIR="$(dirname "$(command -v node)")"

# XML-escape the value, then escape what sed treats as special in a replacement.
sed_value() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/[\\#&]/\\&/g'; }

mkdir -p "$HOME/.claude/conductor-state" "$HOME/Library/LaunchAgents"

sed \
  -e "s#__REPO_ROOT__#$LIVE_DIR#g" \
  -e "s#__HOME__#$HOME#g" \
  -e "s#__NODE_DIR__#$NODE_DIR#g" \
  -e "s#__HUB_URL__#$(sed_value "$HUB_URL")#g" \
  "$TEMPLATE" > "$DEST"
chmod 600 "$DEST"

echo "Wrote $DEST"
echo
echo "This script did not load the job. To load (or reload after an edit):"
echo "  launchctl bootout gui/\$(id -u) $DEST 2>/dev/null || true"
echo "  launchctl bootstrap gui/\$(id -u) $DEST"
echo
echo "To confirm it ran:"
echo "  launchctl list | grep $LABEL"
echo "  tail -f $HOME/.claude/conductor-state/docketship-agent.stdout.log"
echo "  (set -a; . $ENV_FILE; set +a; DOCKETSHIP_HUB_URL=$HUB_URL node $LIVE_DIR/dist/cli.js hub get /api/threads)"
echo
print_other_label_cleanup "$LABEL"
