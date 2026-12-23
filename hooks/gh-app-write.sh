#!/bin/sh
# hooks/gh-app-write.sh: PreToolUse hook shim (matcher Bash) for `docketship hook gh-app-write` (src/hooks/gh-app-write.ts).
# Denies a `gh` write that would post on the signed-in person's login instead of the repo's GitHub App.
# Symlinked into ~/.claude/hooks by `docketship hooks install`.
# Fails open: no Node, no built dist/cli.js, or a crash exits 0.
# Fast path (docketship#360): the rule in src/hooks/gh-app-write.ts matches the literal word `gh` in any case, so a
# payload with neither `gh` nor a `\u00` JSON escape (which can spell `g` or `h`) cannot be denied. It exits here,
# before the Node lookup and the dist/cli.js load.
input=$(cat)
case $input in
  *[Gg][Hh]* | *'\u00'*) ;;
  *) exit 0 ;;
esac
self=$(readlink -f "$0" 2>/dev/null || echo "$0")
repo=$(cd "$(dirname "$self")/.." && pwd)
cli=${DOCKETSHIP_CLI:-$repo/dist/cli.js}
[ -f "$cli" ] || exit 0
[ -f "$repo/hooks/find-node.sh" ] || exit 0
. "$repo/hooks/find-node.sh"
printf '%s\n' "$input" | "$node_bin" "$cli" hook gh-app-write
exit 0
