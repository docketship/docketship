# Link docketship's skills into ~/.claude after a path list

`docketship skills install` prints each path it would write, asks, then links the `docketship` skill into `~/.claude/skills`, removes the links an older install recorded for `docketship-issue-loop` and `docketship-conductor`, and adds a marked docketship block to `~/.claude/CLAUDE.md`. `docketship skills instructions` prints that block's text. `docketship uninstall` removes exactly those paths and the block (the rest of `CLAUDE.md` stays), and the slash-command copies an older `skills install --with-commands` wrote.

## Covers

- subcommands: skills

## Sub-features

- `skills install [--dry-run] [--yes]` symlinks each shipped skill directory from the docketship package. A second run asks nothing and changes nothing. A path that already holds a directory or a link to elsewhere stops the run with exit 1 and nothing written. Without a terminal and without `--yes` it prints the paths and exits 1.
- The install records what it wrote in `~/.local/state/docketship/skills-install.json`. `uninstall` lists and removes the command copies in that record (an older install wrote them) whose text still matches what the install wrote, and names an edited copy under `Kept, edited since install`.

## How to get to it (user's view)

The user runs `docketship skills install` in a terminal, reads the path list, and answers `y`. To leave, the user runs `docketship uninstall --dry-run`, then `docketship uninstall`.

## Driving it with `docketship drive`

These are terminal commands that write into the real home directory, so `drive` does not run them. `tests/integration/skills-install.test.ts` runs them against a temp home.

## Journeys

The live picker does not serve the hub yet. Like the other CLI features, this file carries the shared live-picker journey; a hub journey replaces it at the cutover.

- rows-render: rows >= 1

## End state

After `skills install` then `uninstall --yes`, `~/.claude/skills` holds no `docketship-*` entry.

## Gotchas

- The skill links point into the docketship package that ran `skills install`. Under `npx` that copy sits in npm's cache, so the command prints a warning that names `npm install -g docketship`.
