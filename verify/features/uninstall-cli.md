# Add docketship's Claude hooks after a diff, and remove everything docketship installed

`docketship hooks install` prints the diff to `~/.claude/settings.json`, asks, writes a timestamped backup and adds docketship's own hook entries. `docketship hooks uninstall` removes exactly those entries. `docketship uninstall` unloads and removes the launchd jobs (systemd units on Linux), the hooks, the shipped skills, the slash-command copies `skills install` made and the `tailscale serve` mapping for the hub.

## Covers

- subcommands: hooks, uninstall

## Sub-features

- `hooks install [--with-ask-gate] [--dry-run] [--yes]` links `goal-stop-cap` (and `ask-gate` with the flag) into `~/.claude/hooks` and inserts one hook group per hook into the settings file. No other byte of the file changes, and nothing is removed. Without a terminal and without `--yes` it prints the diff and exits 1.
- `hooks uninstall [--dry-run] [--yes]` deletes the groups and links the install recorded in `~/.local/state/docketship/hooks-install.json`. While the settings file still holds what the install wrote, it restores the backup's original bytes. An install made by the retired shell script has no record; the uninstall then removes the two canonical entries and the links named for them.
- `uninstall [--dry-run] [--purge] [--yes]` lists the `com.docketship.*` jobs, the hook entries and links, the `docketship` skill (and the retired `docketship-issue-loop` and `docketship-conductor` links), the docketship block in `~/.claude/CLAUDE.md` and the hub's `tailscale serve` mapping, then removes them. It keeps `~/.config/docketship` and `~/.local/state/docketship` unless `--purge`, and never touches a Redis server.

## How to get to it (user's view)

The user runs `docketship hooks install` in a terminal, reads the diff, and answers `y`. To leave, the user runs `docketship uninstall --dry-run`, reads the list, then `docketship uninstall`.

## Driving it with `docketship drive`

These are terminal commands that write into the real home directory, so `drive` does not run them. `tests/integration/hooks-install.test.ts` and `tests/integration/uninstall.test.ts` run them against a temp home with a recorded `launchctl` and `tailscale`.

## Journeys

The live picker does not serve the hub yet. Like the other CLI features, this file carries the shared live-picker journey; a hub journey replaces it at the cutover.

- rows-render: rows >= 1

## End state

After `hooks install` then `hooks uninstall --yes`, the settings file holds its original bytes and `~/.claude/hooks` holds no docketship link. After `uninstall --yes`, `launchctl list` names no `com.docketship.*` label.

## Gotchas

- Appending a hook group to a `"Stop": [...]` array that sits on one line rewrites that one line in the diff; the other lines stay.
- The links point into the docketship package that ran `hooks install`. Under `npx` that copy sits in npm's cache, so the command prints a warning that names `npm install -g docketship`.
