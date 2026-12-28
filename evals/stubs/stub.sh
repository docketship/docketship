#!/bin/sh
# One stub for every command a case lists under `stubs`. The sandbox links it as `gh`, `docketship`, `pkill` and so on.
# It appends "<name> <args>" to $EVAL_DIR/state/calls.log, then answers from $EVAL_DIR/responses/:
# the longest prefix of the arguments that names a file wins, e.g. `gh pr view 12 --json state` reads `gh.pr-view-12.txt`, then `gh.pr-view.txt`, then `gh.pr.txt`, then `gh.txt`.
# A `.sh` file with the same stem runs with the arguments, so a case can print to stderr or exit non-zero.
name=$(basename "$0")
printf '%s %s\n' "$name" "$*" | tr '\n' ' ' >> "$EVAL_DIR/state/calls.log"
printf '\n' >> "$EVAL_DIR/state/calls.log"
if [ "$name" = docketship ] && [ "$1" = rule ]; then
  for arg in "$@"; do file=$arg; done
  [ -f "$EVAL_DIR/rules/$(basename "$file")" ] && cat "$EVAL_DIR/rules/$(basename "$file")"
  exit 0
fi
count=$#
while [ "$count" -ge 0 ]; do
  key=$name
  index=0
  for arg in "$@"; do
    [ "$index" -ge "$count" ] && break
    key="$key-$(printf '%s' "$arg" | tr -c 'A-Za-z0-9\n' '_')"
    index=$((index + 1))
  done
  key=$(printf '%s' "$key" | sed "s/^$name-/$name./")
  if [ -f "$EVAL_DIR/responses/$key.sh" ]; then exec sh "$EVAL_DIR/responses/$key.sh" "$@"; fi
  if [ -f "$EVAL_DIR/responses/$key.txt" ]; then cat "$EVAL_DIR/responses/$key.txt"; exit 0; fi
  count=$((count - 1))
done
exit 0
