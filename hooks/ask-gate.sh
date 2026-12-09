#!/bin/sh
# hooks/ask-gate.sh: PreToolUse hook shim (matcher AskUserQuestion) for `docketship hook ask-gate` (src/hooks/ask-gate.ts).
# Denies a question that lacks visible context, asks the owner for a secret, or is Tier 0 (reqts/question-tiers.md).
# Symlinked into ~/.claude/hooks by `docketship hooks install --with-ask-gate`.
# Fails open: no Node, no built dist/cli.js, or a crash exits 0.
self=$(readlink -f "$0" 2>/dev/null || echo "$0")
repo=$(cd "$(dirname "$self")/.." && pwd)
cli=${DOCKETSHIP_CLI:-$repo/dist/cli.js}
[ -f "$cli" ] || exit 0
[ -f "$repo/hooks/find-node.sh" ] || exit 0
. "$repo/hooks/find-node.sh"
"$node_bin" "$cli" hook ask-gate
exit 0
