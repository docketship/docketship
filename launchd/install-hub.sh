#!/usr/bin/env bash
# launchd/install-hub.sh
#
# #2061: renders com.docketship.docketship-hub.plist.template into ~/Library/LaunchAgents and prints the
# launchctl commands to load it and the `tailscale serve` line that publishes it. It never
# loads the job and never runs tailscale: loading is a separate, owner-run step.
#
# The job runs `dist/cli.js hub serve --port <port> --allow-commands` from <main checkout>/.worktrees/picker-live, the worktree the
# docketship-update job keeps built at origin/develop (see install-picker-update.sh), so `hub serve` runs once it is merged
# and the update job has built it. The hub binds 127.0.0.1 only; tailscale serve is what makes it reachable on the tailnet.
#
# Token: DOCKETSHIP_HUB_TOKEN in ~/.config/docketship/env is the one source. The hub and every agent read it from
# that file, so the plist carries no secret. With no such line, this script generates one with `openssl rand -hex 32`,
# appends it to the file (mode 600) and prints nothing about it.
#
# Usage: launchd/install-hub.sh            (DOCKETSHIP_HUB_PORT overrides the default port 8977)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${DOCKETSHIP_HUB_PORT:-8977}"
case "$PORT" in
  ''|*[!0-9]*) echo "DOCKETSHIP_HUB_PORT must be a number, got: $PORT" >&2; exit 1 ;;
esac

MAIN="$(git -C "$SCRIPT_DIR" worktree list --porcelain | awk 'NR==1{print $2}')"
LIVE_DIR="$MAIN/.worktrees/picker-live"
TEMPLATE="$SCRIPT_DIR/com.docketship.docketship-hub.plist.template"
LABEL="com.docketship.docketship-hub"
source "$SCRIPT_DIR/other-labels.sh"
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE_DIR="$(dirname "$(command -v node)")"
ENV_DIR="$HOME/.config/docketship"
ENV_FILE="$ENV_DIR/env"

existing_token() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n -E 's/^[[:space:]]*(export[[:space:]]+)?DOCKETSHIP_HUB_TOKEN=(.*)$/\2/p' "$ENV_FILE" | tail -n 1 | sed -E 's/[[:space:]]+$//'
}

if [ -z "$(existing_token)" ]; then
  mkdir -p "$ENV_DIR"
  touch "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  # A file with no final newline would glue the new line onto its last one.
  if [ -s "$ENV_FILE" ] && [ -n "$(tail -c 1 "$ENV_FILE")" ]; then printf '\n' >> "$ENV_FILE"; fi
  printf 'DOCKETSHIP_HUB_TOKEN=%s\n' "$(openssl rand -hex 32)" >> "$ENV_FILE"
  TOKEN_NOTE="DOCKETSHIP_HUB_TOKEN: generated and appended to $ENV_FILE."
else
  TOKEN_NOTE="DOCKETSHIP_HUB_TOKEN: already in $ENV_FILE."
fi

# reqts/automation-liveness.md: the hub's answer pass runs only when the config names a model command, and docketship#4367: so does the
# curator that proposes lessons from a settled thread (`curator.command`). A config missing either key gets one that runs `claude -p`
# for each missing key; the file is backed up once first, and a key the config already has is left as it is. With no `claude` on PATH
# nothing changes and the script says so.
CONFIG_FILE="$ENV_DIR/config.json"
MODEL_KEYS="answerPass curator"
MISSING_KEYS=""
for key in $MODEL_KEYS; do
  if ! { [ -f "$CONFIG_FILE" ] && jq -e --arg k "$key" 'has($k)' "$CONFIG_FILE" >/dev/null 2>&1; }; then MISSING_KEYS="$MISSING_KEYS $key"; fi
done
# What a hub does without the key, for the note printed when the script cannot write it.
key_effect() {
  case "$1" in
    answerPass) echo "the hub answers no question itself" ;;
    curator) echo "no settled thread proposes lessons" ;;
  esac
}
MODEL_NOTE=""
add_note() { MODEL_NOTE="${MODEL_NOTE}${MODEL_NOTE:+
}$1"; }
if [ -z "$MISSING_KEYS" ]; then
  for key in $MODEL_KEYS; do add_note "$key: already in $CONFIG_FILE."; done
elif ! command -v jq >/dev/null 2>&1; then
  for key in $MISSING_KEYS; do add_note "$key: not configured; \`jq\` is not on PATH. Add $key.command to $CONFIG_FILE by hand."; done
elif ! CLAUDE_BIN="$(command -v claude)" || [ -z "$CLAUDE_BIN" ]; then
  for key in $MISSING_KEYS; do add_note "$key: not configured; \`claude\` is not on PATH, so $(key_effect "$key"). Add $key.command to $CONFIG_FILE once it is."; done
else
  mkdir -p "$ENV_DIR"
  # Adds each key named in $keys that the input lacks; a key the input has keeps its value.
  ADD_KEYS='def model: {command: [$bin, "-p", "--model", "claude-sonnet-5-5"]}; reduce ($keys | split(" ") | map(select(length > 0)))[] as $k (.; if has($k) then . else .[$k] = model end)'
  if [ -f "$CONFIG_FILE" ]; then
    BACKUP="$CONFIG_FILE.bak-$(date +%s)"
    cp "$CONFIG_FILE" "$BACKUP"
    jq --arg bin "$CLAUDE_BIN" --arg keys "$MISSING_KEYS" "$ADD_KEYS" "$BACKUP" > "$CONFIG_FILE.tmp"
    mv "$CONFIG_FILE.tmp" "$CONFIG_FILE"
    chmod 600 "$CONFIG_FILE"
    VERB="added to $CONFIG_FILE (backup: $BACKUP)."
  else
    printf '{}' | jq --arg bin "$CLAUDE_BIN" --arg keys "$MISSING_KEYS" "$ADD_KEYS" > "$CONFIG_FILE"
    chmod 600 "$CONFIG_FILE"
    VERB="created $CONFIG_FILE."
  fi
  for key in $MODEL_KEYS; do
    case " $MISSING_KEYS " in
      *" $key "*) add_note "$key: $VERB" ;;
      *) add_note "$key: already in $CONFIG_FILE." ;;
    esac
  done
fi

mkdir -p "$HOME/.claude/conductor-state" "$HOME/Library/LaunchAgents"

sed \
  -e "s#__REPO_ROOT__#$LIVE_DIR#g" \
  -e "s#__HOME__#$HOME#g" \
  -e "s#__NODE_DIR__#$NODE_DIR#g" \
  -e "s#__PORT__#$PORT#g" \
  "$TEMPLATE" > "$DEST"
chmod 600 "$DEST"

echo "Wrote $DEST"
echo "$TOKEN_NOTE"
echo "$MODEL_NOTE"
echo
echo "This script did not load the job. To load (or reload after an edit):"
echo "  launchctl bootout gui/\$(id -u) $DEST 2>/dev/null || true"
echo "  launchctl bootstrap gui/\$(id -u) $DEST"
echo
echo "To publish the hub on the tailnet (the hub itself listens on 127.0.0.1 only):"
echo "  tailscale serve --bg --https=$PORT http://localhost:$PORT"
echo
echo "To confirm it ran:"
echo "  launchctl list | grep $LABEL"
echo "  (set -a; . $ENV_FILE; set +a; DOCKETSHIP_HUB_URL=http://127.0.0.1:$PORT node $LIVE_DIR/dist/cli.js hub get /api/system)"
echo "  tail -f $HOME/.claude/conductor-state/docketship-hub.stdout.log"
echo
echo "Then, on each machine that runs T3: launchd/install-agent.sh <hub url>"
echo
print_other_label_cleanup "$LABEL"
