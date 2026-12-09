# hooks/find-node.sh: sourced by hooks/ask-gate.sh and hooks/goal-stop-cap.sh; sets node_bin to a Node binary, or exits 0 when none exists.
# It must stay sourced, never run as a child process: the `exit 0` ends the calling hook, which fails open.
# dist/cli.js imports node:sqlite (Node 24 or newer). Prefer a direct binary, newest version first:
# the vite-plus runtime the picker commands use, then nvm. The vite-plus `node` shim on PATH fails
# inside hooks when its manifest does not parse.
node_bin=${DOCKETSHIP_NODE:-}
if [ -z "$node_bin" ]; then
  node_bin=$(
    for p in "$HOME"/.local/share/vite-plus/js_runtime/node/*/bin/node "$HOME"/.nvm/versions/node/v2[4-9]*/bin/node; do
      [ -x "$p" ] || continue
      v=$(basename "$(dirname "$(dirname "$p")")")
      echo "${v#v} $p"
    done | sort -V | tail -1 | cut -d' ' -f2-
  )
fi
[ -n "$node_bin" ] || node_bin=$(command -v node 2>/dev/null)
[ -n "$node_bin" ] || exit 0
