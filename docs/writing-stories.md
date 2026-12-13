# Story format

A story is a GitHub issue that docketship can hand to one Claude Code thread and check without you. This guide shows the issue format, how to write Done-when items that `docketship done-check` can run, and a complete example. [concepts.md](concepts.md) defines the words used here (epic, story, Done-when, policy).

## The skeleton

`docketship body-template acme/widgets story` prints the story skeleton for a repo. It takes the first of these that exists:

1. A personal copy, `body-story.md` in `~/.config/docketship/templates/` (the `templatesDir` setting).
2. The repo's `.github/ISSUE_TEMPLATE/story.md`, or a `story.yml` or `story.yaml` issue form in the same folder.
3. The skeleton that ships with docketship.

`docketship body-template acme/widgets epic` and `docketship body-template acme/widgets pr` print the epic and pull request bodies the same way. The shipped story skeleton reads:

```markdown
<One plain sentence a reader with no context understands: what this story changes and why it matters.>

## Done when

- `test:` <a failing-first test at the HTTP or CLI boundary, naming the observable>
- `cmd:` <a command and the output it must print>
- `owner:` <only a check the owner alone can make>

## Won't

- <a nearby thing this story leaves out>

## Related

- #<n>: <assumption both stories share>. agrees | conflicts: <how, and how it resolves>
- none found: <search run>

blocked by: <a story that must merge first, or delete this line>

Epic: <owner/repo#N>
```

## First sentence

The first line says what the story changes and why it matters, in one plain sentence that a reader with no other context understands. The shipped skeleton asks for exactly this sentence before any section.

## Done when

The `## Done when` heading starts a list of items. Each item is a bullet that begins with one tag in backticks: `` - `cmd:` ... ``. A checkbox form, `- [ ] cmd: ...`, also works for `cmd:` and `journey:`; a checkbox `journey:` with no backticks needs a `<feature>/<name>` right after the tag. A plain `- cmd: ...` bullet without a checkbox works only when a command in backticks comes right after the tag, and that command is `true`, `false`, a lone `./script`, or several words that start with a script path or a known program such as `pnpm`, `git` or `rg`. No command in the bullet may change cloud infrastructure (`pulumi up`, `terraform apply`, a mutating `aws` call). Any other plain `- cmd:` bullet runs nothing, and the story lint quotes the line.

| Tag | Write it when | What happens to it |
| --- | --- | --- |
| `test:` | A test can prove the story. Name the observable it asserts. | The thread writes the test first, watches it fail, then builds. `done-check` does not run it. |
| `cmd:` | A command can prove the story. | `done-check` runs the command at the pull request's head commit. |
| `owner:` | Only the owner can check it: a secret, a restart, spend, a production merge, an epic closure, a spec approval, or a step the `## Won't` section reserves for the owner. | A person. The item reads `- [x]` once a comment or an `## Answers` line records the owner doing it. |
| `journey:` | A repo defines repeatable end-to-end journeys under `verify/features/` (configured via `journeys:` in `.github/docketship.yml`). | `done-check` runs the named `<feature>/<name>` journey against the pull request. |

A thread writes an `owner:` item only for those cases. A check that Claude can run is a `cmd:` or `test:` item. An `owner:` item names what the owner opens and where, as a URL or a file link.

### Write a `cmd:` item

`done-check` treats the item as follows:

- The command is the first backtick span after the tag that has a space in it, starts with `./`, `../`, `/`, `~/` or `$(`, or is a single word with no file extension. A lone `CLAUDE.md` is read as a filename and skipped.
- A later span is a second command, and `done-check` runs it too, when both of these hold. The text before it ends in `and`, `then` or `&&` (or is only a comma or semicolon right after a command). The span is `true`, `false`, a lone `./script`, or several words that start with a script path or a known program such as `pnpm`, `git` or `rg`. Each command runs in its own shell at the repo root, so a `cd` does not carry over. The item passes only when every command passes, and `exits N` goes inside that command's backticks. Any command in the item (including the first) that changes cloud infrastructure (`pulumi up`, `terraform apply`, a mutating `aws` call) or writes to a database (`psql -c "DELETE ..."`, `prisma migrate deploy`, `alembic upgrade`, `dropdb`) makes the whole item unrunnable. A script that writes through its own code, such as `python scripts/repair.py --repair`, shows nothing in its text and still runs. Write quoted output after another word, such as "prints".
- The exit code is checked first. A command must exit 0, or `N` when the command ends in `exits N` inside its backticks (`` `grep -q TODO src/widgets.ts exits 1` `` asserts that no TODO remains).
- A whole number is checked too. When the item reads `` `rg -c TODO src/widgets.ts` prints `2` ``, the last non-blank line the command writes to stdout must be `2`. The words between the two spans are `prints`, `prints only`, `prints exactly`, `exits 0 and prints` or `then prints`.
- `done-check` compares no other text after a command: a value that is not a whole number (`` prints `0 failed` ``), a range (`` prints `1` or more ``), a number followed by a unit (`` prints only `26` values ``), a first line of more output (`` prints `0` and then `5 passed` ``) and the other branch of an "or" are for readers.
- The command's output lands in the pull request comment, so write commands whose output shows why they passed. The comment keeps the last 40 lines of each item.
- The command runs in a scratch checkout of the head commit, on the Node version the repo's CI uses, and stops after 10 minutes.
- `<pr>`, `<sha>` and `<head sha>` in the command become the pull request number and head commit. `<merge sha>` becomes the merge commit, and the item then runs after the merge. A span that holds only one of these values is not the command: in `` `cmd:` at `<merge sha>`: `scripts/smoke.sh` ``, `scripts/smoke.sh` runs, after the merge.
- A check that can pass only once the change is deployed starts with `post-deploy` right after the tag, before its command: `` `cmd:` post-deploy `scripts/smoke.sh prod` ``. `done-check` leaves it for the merge commit, so the open pull request does not turn red on it. The word elsewhere in the item changes nothing.
- A second span written `` known-bad: `<command>` `` runs a check on input the item must reject. The item fails when that command exits 0.

```markdown
- `cmd:` `node scripts/check-csv.mjs out/widgets.csv` known-bad: `node scripts/check-csv.mjs fixtures/empty.csv`
```

A good item and a bad item for the same story:

```markdown
- `cmd:` `pnpm exec vitest run --maxWorkers=2 tests/widgets/export.test.ts` passes.
- `cmd:` `Run the export and check the header`
```

The first item exits 0 only when the export test passes, and the pull request comment shows the runner's count line. The second item holds prose in its backticks, so `done-check` runs `Run` as a program, gets `command not found` and marks the item `unrunnable`.

### Habits that keep an item checkable

The threads that draft Done-when items for docketship follow these rules, and they apply to a story you write by hand:

- A `cmd:` item checks only output that the change produced. It runs against a fresh log or a file the command writes itself, and never counts lines in a log that already holds lines from before the change.
- A timing item names its load condition (the load average it holds under) and how it is measured (the command and the number of runs).
- No item waits on elapsed time. An item that needs a day of data becomes a check that runs now.
- A story that changes what existing rows, cards, records or files show carries a `cmd:` item that brings every existing item to the new shape and prints how many it changed and how many remain.

### Lint a story before you file it

`docketship done-check --lint <body-file>` reads a story body, runs no command and prints one finding per rule a `cmd:` item breaks. It exits 1 when it prints a finding, 2 when it cannot read the file, and 0 after `0 findings`. It does not read `test:`, `owner:` or `journey:` items. It also quotes each plain `- cmd:` bullet that `done-check` skips.

| Rule | Flags | Fix |
| --- | --- | --- |
| `no-command` | The item has no command in backticks. | Put the command in backticks. |
| `unread-line` | A plain `- cmd:` bullet that does not open with a program command in backticks, or that changes cloud infrastructure, writes to a database, runs `tailscale down` or `tailscale logout`, or runs `launchctl bootout`, so `done-check` skips it. | Put the command right after the tag, or write a plain bullet with no `cmd:` tag for an observation. |
| `placeholder` | A `<name>` other than `<pr>`, `<sha>`, `<head sha>` or `<merge sha>`. | Write the real value. |
| `github-write` | The command writes to GitHub: `gh api` with `-X POST`, `PATCH`, `PUT` or `DELETE`, or with `-f`, `-F`, `--field`, `--raw-field` or `--input`; `gh issue` or `gh pr` with `create`, `edit`, `comment`, `close`, `reopen`, `merge`, `review` or `ready`; `gh release`, `label`, `repo`, `workflow` or `run` with a write verb; `git push`. The words inside a quoted argument to `rg`, `grep` or `git grep` are no write. | Check the result with a read, or move the write to the thread. |
| `infra-change` | The command changes cloud infrastructure (`pulumi up`, `terraform apply`, an `aws` write). | Check the result with a read. |
| `database-write` | The command writes to a database (a SQL client with a write statement, a migration CLI, `dropdb`). | Check the result with a read. |
| `tailnet-cut` | The command runs `tailscale down` or `tailscale logout`, which would cut the tailnet on the machine that runs it. | Make it a step a person takes, with no `cmd:` tag. |
| `service-stop` | The command runs `launchctl bootout`, which would stop a running launchd service on the machine that runs it. | Make it a step a person takes, with no `cmd:` tag; `launchctl print` reads the state and runs. |
| `names-done-check` | The command runs `done-check`, which would recurse. The words inside a quoted argument to `rg`, `grep` or `git grep` are no run. | Remove it. A path such as `tests/unit/done-check.test.ts` is fine. |
| `unknown-command` | The first word is no shell word, no program on PATH, no path in the repo and no path another line of the story names. | Start the command with a program. |
| `machine-path` | An absolute `/Users` or `/home` path. | Use a path relative to the checkout. |
| `unbuilt-dist` | The command reads `dist/` and no `pnpm build`, `npm run build`, `tsup` or `vite build` comes before it. | Add `pnpm build &&` in front. |

The hub adds three more findings to a story's row, which then reads Draft with a Define button:

- A `cmd:` item whose first word is an HTTP method (`GET`), starts with a capital letter, is digits alone (the quoted output `0 failed`), or is a bare filename: "Done-when cmd item N runs `X`, which is not a command".
- A `**Done when**` bold line where the heading `## Done when` belongs.
- A story with no `## Related` section.

## Won't

`## Won't` lists nearby work that the story leaves out, one bullet each. A thread keeps to it, and widening it needs the owner's approval. Name the tempting extra: the logo, the second format, the neighboring page.

## Related

Check open stories and pull requests under the same epic for shared files before filing. For an existing story, run `docketship story related acme/widgets <number>` to list other stories under the epic, stories that cite the same repo paths, and open pull requests that touch them. Write each finding under `## Related` as one line:

- `- #38: both stories read widgets through src/widgets/list.ts. agrees`
- `- #39: both stories change the widget list route. conflicts: this one waits on #39's pagination change, so it carries a blocked-by link to #39.`
- `- none found: no open story or pull request shares a path.`

Note any unresolved conflict under `## Parked` in the issue body so it reaches **Needs you**.

## Overlap

`docketship story file` runs the same lookup before it creates the issue. When the lookup returns a story or an open pull request, the body needs one `## Overlap` line for each of them, or the command exits non-zero, creates nothing and prints each missing candidate's number and title:

- `- supersedes #38`: this story replaces #38. After it files the new story, `story file` closes #38 as not planned with a comment that links the new story.
- `- extends #39`: this story builds on #39 and keeps it open.
- `- distinct from #40: it exports the list, #40 imports it.`: a reason is required.

A pull request candidate takes `extends` or `distinct from`. No command decides which line is right; the author does. To check a draft before filing, run `docketship done-check --lint story.md --repo acme/widgets --parent 40`, which prints an `overlap` finding for each candidate without a line (add `--number <N>` for a story that is already filed, so it does not list itself).

## Epic and blocked by

The `Epic:` line tells a reader which epic the story serves. The hub finds the epic through GitHub's sub-issue link, so file the story linked to its epic with `docketship story file` (note: `gh issue create` has no `--parent` flag):

```bash
docketship story file acme/widgets --parent 40 --title "Export the widget list as CSV" --body-file story.md
```

A story with no epic parent reads as a data problem ("no epic") on its row.

## Moving stories to another tracker

`docketship story move <from-repo> <to-repo> <N>...` moves open stories from one repo to another. For each story it first dry-runs the `cmd:` Done-when items against the target repo's `develop` (a scratch worktree of the checkout in `--repo-dir`, default the current directory; nothing is posted). A story whose Done-when lines are all `cmd:` items that pass is listed as `looks done` and not filed. A body from an author the done-check trust rules refuse runs nothing.

The rest are filed through the same path as `story file`: each gets a `## Related` list for the target repo (the source list is dropped), private terms are masked when the target repo is public, and a `## Overlap` section in the source body is kept. The target epic is the one whose title matches the source story's epic, created when missing; `--parent <epic>` names one instead. An `on-hold` label is copied, and created in the target repo when it lacks it. `--branch <name>` replaces `develop`. A closed story is listed and not moved.

```bash
docketship story move acme/old-tracker acme/widgets 71 79 81 --repo-dir ~/Sites/widgets
```

`blocked by:` names a story that must merge first. The line is for readers. The hub reads GitHub's `blocked_by` link, which you add with the blocker's issue id (the number the API calls `id`, not the `#` number):

```bash
gh api repos/acme/widgets/issues/42/dependencies/blocked_by -X POST -F issue_id=<blocker's issue id>
```

The row reads "Blocked on #41" until the blocker closes. Autostart then starts the story.

Run `docketship story edges acme/widgets` to list every open `blocked_by` link. A link reads `no shared path` when the two stories cite no common repo path and their open or merged pull requests change no common file. Such a link may be making work wait that could run in parallel. The command changes no link.

## Who can file

A story that a login outside the trusted set filed stays held until a trusted login adds the `approved` label. The trusted set is the repo owner, the install's owner, every login whose GitHub association with the repo is OWNER, MEMBER or COLLABORATOR, and the repo policy's `trusted_authors`. `done-check` also refuses to run the `cmd:` items of a body that an untrusted login wrote or last edited (it passes over edits by the docketship GitHub App), so write `cmd:` items only in repos whose issue authors you trust.

## Complete example

This story belongs to the epic "CSV export" (`acme/widgets#40`). It waits for story #41, which adds the `/api/widgets` list route.

```markdown
The widget list page gets an Export CSV button, so a shop owner can open the whole list in a spreadsheet.

## Done when

- `test:` `GET /api/widgets.csv` with two stored widgets answers 200 with `text/csv`, a header row `id,name,price` and two data rows. The test fails before the change.
- `cmd:` `pnpm exec vitest run --maxWorkers=2 tests/widgets/export.test.ts` passes.
- `cmd:` `pnpm typecheck` exits 0.

## Won't

- Excel (`.xlsx`) output.
- A filtered export. The button exports every widget.

## Related

- #38: both stories read widgets through `src/widgets/list.ts`. agrees

blocked by: #41

Epic: acme/widgets#40
```

`docketship done-check --lint` prints `0 findings` for this body. When the thread opens its pull request, `done-check` runs the two `cmd:` items at the head commit and posts `docketship/done-when`. With `risk: low` and `auto_merge: true` in the repo's policy and no merge hold, the pull request then merges after the `merge_window`. Otherwise the row shows a Merge button.
