# Edit an issue or PR body without losing another writer's edit

`docketship body-edit <owner/repo> <number>` edits an issue or PR body by one named change and keeps every edit another writer made after the thread read the body. GitHub's `PATCH /issues/{n}` takes no precondition, so the command reads the body, reads it again right before it writes, and writes only when `updated_at` has not moved (docketship#427).

## Covers

- subcommands: body-edit

## Sub-features

- `--append-file <path>` appends the file's text as a block after the body.
- `--replace '<old>' --with '<new>'` swaps one exact string that appears once in the body.
- A write whose `updated_at` moved since the first read re-applies the change to the fresh body, up to 3 tries.

## How to get to it (user's view)

A thread runs the command that `rules/body-edits.md` prints (`docketship rule rules/body-edits.md`). A terminal runs `docketship body-edit o/r 7 --append-file block.md`.

## Journeys

The live picker does not serve this command. Like the other CLI features, this file carries the shared live-picker journey.

- rows-render: rows >= 1

## End state

The command prints the issue or PR URL and exits 0 after a write. An edit another writer made between the thread's read and its write is in the final body, next to the thread's change.

## Gotchas

- A change that cannot finish exits 1 and writes nothing: a replace string that appears 0 or 2 or more times, or a body that changed on each of 3 tries (the message names `owner/repo#number`).
- A usage error exits 2 before any request.
- A few milliseconds remain between the second read and the write. A person editing in the GitHub web UI inside that window still loses the edit.
- A comment or push on a PR also moves `updated_at`, so a busy PR can cost a retry.
