# The `## Done when` block from Example-Org/example-app#1590

The three `cmd:` bullets below are copied from the PR body at `d16c3f8e1`. A backticked filename or a path pattern with
`<slug>` comes before the real command in each of the first two.

## Done when

- `cmd:` entries live one per file in `mistakes/YYYY-MM-DD-<slug>.md`, and `MISTAKES.md` keeps only the format and the instruction to add a file: `/usr/bin/grep -c '^## 20' MISTAKES.md` prints `0`, and `ls mistakes | wc -l` prints the number of entries `MISTAKES.md` held before the PR (151 on 2026-10-26)
- `cmd:` `CLAUDE.md`'s MISTAKES.md section names the directory: `/usr/bin/grep -n 'mistakes/' CLAUDE.md` prints a line under `## MISTAKES.md`
- `cmd:` existing entries move into the directory in the same PR: `git diff --name-only origin/develop...HEAD` lists `MISTAKES.md` and the new `mistakes/` files
