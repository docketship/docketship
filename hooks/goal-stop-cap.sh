#!/bin/sh
# hooks/goal-stop-cap.sh: Stop hook shim for `docketship hook goal-stop-cap` (src/hooks/goal-stop-cap.ts).
# Ends a /goal rejection loop after two consecutive rejections when the story's issue marker reads
# `blocked` or `needs-input`. Symlinked into ~/.claude/hooks by `docketship hooks install`.
# Fails open: no Node, no built dist/cli.js, or a crash exits 0.
self=$(readlink -f "$0" 2>/dev/null || echo "$0")
repo=$(cd "$(dirname "$self")/.." && pwd)
cli=${DOCKETSHIP_CLI:-$repo/dist/cli.js}
[ -f "$cli" ] || exit 0
[ -f "$repo/hooks/find-node.sh" ] || exit 0
. "$repo/hooks/find-node.sh"
"$node_bin" "$cli" hook goal-stop-cap
exit 0
