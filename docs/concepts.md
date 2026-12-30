# Concepts

Docketship reads your GitHub issues, starts Claude Code threads in T3 Code on the stories that are ready, checks each finished pull request against the story's Done-when lines, and merges the work that repo policy allows. The work that needs a person reaches you as a card on the page or as a T3 thread.

Two programs run on your Macs. The hub is one always-on process that reads GitHub, derives every row you see and serves the page over your tailnet. An agent runs on each Mac that works threads; it reports that Mac's T3 threads to the hub and carries out the hub's commands (create a worktree, send a message, settle a thread). `npx docketship setup` installs both.

The examples use a fictional repo, `acme/widgets`.

## Project

A project is one GitHub repo that docketship tracks. The hub keeps its projects in a registry file (`projects.json` in `~/.config/docketship/`), and each entry names its repo in a `tracker` line such as `github acme/widgets`. You add a project by ticking the repo in the Repos section of the setup page and pressing Track N repos. The hub lists the stories, epics, pull requests and environments of every project that has a GitHub tracker.

Each project resolves its own policy (see "Repo policy"). A project's checkout is the `dir` of its registry entry. When the Mac has no such directory, the agent clones the repo under `~/.local/state/docketship/clones/` and T3 Code needs that directory as a project.

## Epic

An epic is a GitHub issue labelled `epic` that groups stories and carries no behavior of its own. By convention its title starts with `EPIC:`.

```text
EPIC: CSV export: a shop owner can take the widget list into a spreadsheet
```

A story belongs to an epic through GitHub's sub-issue link: file the story with `docketship story file <owner/repo> --parent <epic>`. A story with no epic parent reads as a data problem ("no epic") and the row offers Fix. The epic body follows the same skeleton as a story (an opening sentence, `## Done when`, `## Won't`) and carries a phase label (`phase:explore`, `phase:build`, or `phase:tail`). Sub-issue links are the record of which stories belong to the epic; you do not need to maintain a manual `## Stories` list.

A label `proposed` on an epic makes its row read Proposed, with an Activate button. When the last story under an epic closes, the epic row reads "All stories closed" and its Verify button starts a thread that checks the epic's own Done-when. You close the epic.

## Story

A story is a GitHub issue that one thread can build in one pull request. It has a `## Done when` section (the checks that prove it works) and a `## Won't` section (what the story leaves out). A thread that wants to widen `## Won't` asks the owner first. [writing-stories.md](writing-stories.md) shows the full format and a complete example.

```markdown
The widget list page gets an Export CSV button, so a shop owner can open the whole list in a spreadsheet.

## Done when

- `test:` `GET /api/widgets.csv` with two widgets returns a header row and two data rows.
- `cmd:` `pnpm exec vitest run --maxWorkers=2 tests/widgets/export.test.ts`

## Won't

- Excel (`.xlsx`) output.
```

One story gets one branch (`story/` plus the epic code, the issue number and a slug) and one pull request. By default, briefs branch from and target `develop`; set `baseBranch` in `config.json` for repos that use `main`.

## Done-when tags

Each item under `## Done when` starts with one tag. The tag decides who checks the item and how.

| Tag | What the item says | Who checks it |
| --- | --- | --- |
| `test:` | A test fails before the change and passes after it, written at the HTTP or CLI boundary. | The thread writes the test first and pastes the runner's count line. `docketship done-check` does not run `test:` items. |
| `cmd:` | A shell command whose exit code proves the item. | `docketship done-check` runs it. |
| `owner:` | A check only the owner can make, such as a secret, a restart, spend, a production merge, an epic closure or a spec approval. | The owner. `docketship done-check` ignores `owner:` items. |

A fourth tag, `journey:`, names a sandbox journey from the repo's `verify/features/` folder. Only repos that keep such a folder use it.

### Done-check on a `cmd:` item

`docketship done-check <owner/repo> <pr>` reads the `cmd:` items from the body of each issue the pull request closes (from the pull request's own body when it closes none). For each item it:

1. Checks out the PR's head commit in a scratch worktree.
2. Runs the item's command there, with the Node version the repo's CI uses and a 10-minute limit. `--item-timeout <minutes>` sets another limit for one run. The hub's run takes its limit from a line of its own in the PR body, `Done-check item limit: <minutes> minutes`, which stands alone on its line (a missing line, or one that is not a positive number, keeps 10 minutes; `--item-timeout` wins over the line). Without the line, `done_check.item_limit` in the repo's `.github/docketship.yml` on the default branch sets the limit for every PR in the repo. The hub stops a whole run at 25 minutes, so a line asking for more holds each item to 25 minutes and the PR comment says so. An item cut at the limit reads `unrunnable` and its comment names the limit and this flag.
3. Compares the exit code with the item's expected code: 0, or the `N` in a trailing `exits N` inside the command's backticks. When the item says the command prints a whole number (`` prints `2` ``), it also compares that number with the last non-blank line of the command's stdout.
4. Posts a `docketship/done-when` commit status (`success` or `failure`) and one pull request comment that lists every item with its status and the last 40 lines of its output.

An item ends as `pass`, `fail`, `unrunnable` or `after-merge`. The hub runs `done-check` once for each green head commit of every open, non-draft pull request in a repo that has autostart on, and you can run it by hand. On a story branch, a later edit that leaves the pull request body with no closing keyword and no `Refs` or `Part of` line makes the hub run it again at that commit. A failed `docketship/done-when` status turns the pull request red, so the hub can start a Fix thread for that commit.

An item is `unrunnable` when running it unattended would be wrong or impossible: it has no command in backticks, it holds a `<placeholder>` with no value, it writes to GitHub (`gh issue edit`, `git push` and similar), it runs `done-check` itself, it names an absolute `/Users` or `/home` path the machine lacks, or its first word is no program (`command not found`). An item that names `<merge sha>` waits as `after-merge`. After the pull request merges, the hub runs it at the merge commit, posts the result on the pull request and checks the passed items off under `## Handoff` on the closed issue.

A body that a login outside the trusted set wrote or last edited supplies no items. An edit by the docketship GitHub App does not count as the last edit: the newest edit by anyone else does. The trusted set is the repo owner, the install's owner, every login whose GitHub association with the repo is OWNER, MEMBER or COLLABORATOR, and the `trusted_authors` logins. For such a body `done-check` posts the status as `pending` with `untrusted body` and starts no command. The PR comment names each refused body's failing login and its role, `author` or `editor`, and quotes nothing from the body. A body whose whole edit history never held a `cmd:` or `journey:` item holds nothing: `done-check` posts no status for it.

### The `owner:` item

An `owner:` item becomes `- [x]` only when a comment or an `## Answers` line records the owner doing it. The story is not done while one `owner:` item stays `- [ ]`. After a merge, a closed story with open owner items reads "N items to accept" on the page, with Accept item and File follow-up buttons.

## Repo policy

Repo policy is the set of per-repo settings that decide how much docketship does without you. `docketship policy acme/widgets` prints each key with the layer that set it. Add `--scope story` to print the resolved fields `risk`, `ship`, `merge`, `decide`, `merge_hold`, `story_default`, `approval_labels`, `autostart` and `holds`.

### Layers

Each key takes the last layer that sets it:

1. Package defaults.
2. The workspace default config: a JSON file named by `defaultConfigPath`, whose `policy` block holds the same keys (`default-config.example.json` shows the shape).
3. The repo's entry in `projects.json`.
4. The repo's committed `.github/docketship.yml`. The hub reads it through the GitHub API, so no clone is needed. The file holds only the keys the repo changes, and an unknown key makes the whole file invalid.

The `merge_hold` lists are the exception: a layer adds its patterns to the lower layers' patterns, so a repo file cannot loosen a hold. A repo with no file costs one probe every 10 minutes. A present file is revalidated by ETag.

```yaml
# .github/docketship.yml in acme/widgets
risk: low
auto_merge: true
merge_window: 1h
merge_hold:
  hold_paths:
    - infra/**
```

### Keys

| Key | Value | Meaning |
| --- | --- | --- |
| `risk` | `low`, `some`, `high` | `low` is the only value that lets a pull request merge without you. `some` and `high` hold every pull request for you and set `story_default` to `proposed`; `high` also ships pull requests as drafts. |
| `auto_merge` | `true`, `false` | Lets the hub merge a green pull request. Default `false`. |
| `scope_risk` | `story: low\|some\|high` | Overrides `risk` for a story's pull request. |
| `merge_hold` | `hold`, `hold_paths`, `labels` | Holds a pull request for you. `hold` holds regular expressions matched, ignoring case, against the PR's title, body and head branch. `hold_paths` holds globs matched against changed files. `labels` holds story labels. |
| `story_default` | `active`, `proposed` | Whether a new story starts approved or waits for Approve. Unset, `risk` decides: `some` and `high` give `proposed`. |
| `tracker` | `github <owner>/<repo>` | The repo the project reads. |
| `stale_after` | `<n>d` or `<n>h` | How long a ready, answer-needed or blocked story may go unconfirmed before the row reads stale. Default `3d`. |
| `epic_stale_after` | `<n>d` or `<n>h` | The same for an active epic with no progress. Default `14d`. |
| `stall_limit` | `<n>m` | How long a running thread may stay quiet before the row reads "Stalled: quiet". Default `30m`. |
| `merge_window` | `0`, `<n>h`, `<n>d` | How long an auto-merge pull request waits after it opens. `0` merges as soon as checks pass. Default `6h`. |
| `autostart` | `max`, `labels` | Lets the hub start stories itself (see "Autostart"). Unset: off. |
| `approval_labels` | list of labels | A story with one of these labels waits for Approve even under `story_default: active`. Default `risk/security`, `risk/irreversible`, `compliance/*`, `needs-decision`. |
| `trusted_authors` | list of logins | Logins trusted beside the repo owner and GitHub's OWNER, MEMBER and COLLABORATOR associations. A story from anyone else is held until a trusted login adds `approved`. |

[configuration.md](configuration.md) lists the remaining keys. Three more fields appear only in the `--scope` output, because the hub derives them:

| Field | Value |
| --- | --- |
| `merge` | `true` when `risk` is `low` and `auto_merge` is `true`; otherwise `false`. |
| `ship` | `draft` when `risk` is `high`; otherwise `ready`. |
| `decide` | Always `guess`: a thread takes the narrower, reversible option, logs it under `## Guesses` in the story and continues. |

### Merge floors

A pull request waits for you, whatever `auto_merge` says, when any of these holds: the PR carries the `needs-review` label, a `merge_hold` entry matches, an `approvals:` gate is uncleared, `risk` is not `low`, the PR promotes `develop` into `main`, or the PR has no CI checks. The row then reads `Review: <reasons>`. Its Merge button asks for confirmation, and it stays disabled while the pull request has no checks.

With `auto_merge: true` and no hold, a green pull request reads `Auto-merges at <time>`, `merge_window` after it opened. The hub merges it then. Merge now skips the wait.

## Autostart

Autostart lets the hub start eligible stories without a press of Start. It runs on the hub at least once a minute, and each pass starts every story it may.

A story is eligible when:

- the story's repo is on the autostart list (the Settings page's "Autostart repos" card shows it, and Track N repos on the setup page writes it), or no list exists and the repo's policy sets `autostart`;
- the issue is open, its row reads Ready, and T3 answers;
- the issue carries every label in `autostart.labels` (default `approved`) and none of `needs-decision`, `ready-for-human` or `standing`;
- the issue does not carry `agent-in-progress`, the label a thread adds when it claims the story (the hub drops a claim after 24 hours with no thread and no open pull request);
- the issue has no `## Parked` entry and no closing pull request;
- fewer than two of the story's runs were cancelled in the last hour.

A story with no `## Done when` section also qualifies; the thread writes one. Each pass respects four limits: `autostart.max` running threads in the repo (1 for a listed repo whose policy sets none), a threads-per-machine cap (default 4, less 2 slots kept for threads you start yourself), an hourly launch rate (default 20 per machine) and a machine load limit. Candidates sort by repo order in the list, then oldest first; bugs past their budget go first, and a story order the owner set goes before age.

The same switch gates the hub's automatic retries, Fix threads for red pull requests and `done-check` runs in that repo. To stop autostart, see [faq.md](faq.md).

## Needs you

Needs you is the queue of rows that wait on the owner. The home page shows it as a card, and the `/needs` page steps through the rows one at a time. Each row carries a kind:

| Kind | What waits on you | Button |
| --- | --- | --- |
| answer | A thread asked a question, or a story has a `## Parked` entry or the `needs-decision` label. | Answer |
| review | A story has a `needs-review` marker or label, a pull request has a merge hold, or a thread says the work is done. | Review, Settle |
| approve | A story waits for the `approved` label (`story_default: proposed`, or an approval label). | Approve |
| verify | Every story under an epic closed. | Verify |
| close | Every story a pull request closes is already closed. | Close PR |
| accept | A closed story has `owner:` items nobody accepted. | Accept item |
| merge | A pull request is mergeable and waits for you. | Merge |
| stopped | A marker says the story is active and no thread runs. | Start |
| fix | A pull request or environment is red, or a thread errored, stalled or failed to launch. | Fix, Start new, Retry |

The Home **Needs you** card counts open answers, reviews, approvals, and checks (verify and close rows), leaving fix rows out. The `/needs` page sorts every open decision into five buckets, in review order:

| Bucket | Rows in it |
| --- | --- |
| Do now | The row holds up two or more open stories, or the thread tagged it `HIGH:`. |
| Quick | A yes, a close, or a confirm, such as a green small pull request or a question with a recommendation. |
| Deep | Infrastructure, security, or design work, a red or large pull request, or a card with no brief. |
| Hands-on | A manual step outside the page (adding a secret, flipping an admin setting, checking a live deploy), then reporting back. |
| Not yours | The row waits on someone else, such as an external approval gate or outside reviewer. |

A thread that hands you a decision writes a brief first: What (one sentence), Why owner, Evidence, Recommendation (one option is marked `(Recommended)`), Options, and Run when you must run a command. The card shows the brief, and pressing an option sends your answer to the thread.

### Clear days

On a day with 20 or more merges into `develop`, the fix rows of Needs you hold no pull request whose only reasons are a merge conflict or a red check that a Fix thread can clear. `docketship fix-clear <owner/repo>` checks this rule. It counts the repo's `develop` merges since 00:00 UTC and reads every pull request row on the hub.

- `fix-clear` exits 0 on a clear day. It also exits 0 on a day with fewer than 20 merges, which proves nothing either way.
- `fix-clear` exits 1 when a fix row holds a pull request a Fix thread can clear, and names each one.
- `fix-clear` exits 3 when the hub or `gh` does not answer.
- A row gated on a person or the launch cap does not count against the rule: a Fix that ended waiting on someone, a held or blocked story, a merge hold, a spent Fix budget, a provider quota, a lost Claude sign-in, a thread that is live and asking a question, or a pull request younger than the new-PR wait (10 minutes), which the hub launches no Fix on yet. `fix-clear` prints how many it left out.
- A stacked pull request does not count either. Its Fix waits for its base branch to merge.
- The hub records the result itself where the config sets `clearDay` (`repo` and `epic`). Every 15 minutes it counts the repo's `develop` merges since 00:00 UTC. On a day with 20 or more, it applies the same rule to the Fix rows and posts one comment on the epic: `fix-clear: clear on a N-merge day`, or `fix-clear: not clear` with each pull request a Fix thread can clear. The comment holds the date and the hub's build id. The hub posts each result once per day, so epic verification does not depend on someone running `fix-clear` on a busy day. A day with fewer than 20 merges posts nothing.

## Threads

A press of Start, or an autostart pass, turns a story into a T3 thread. The agent creates a worktree under the project's `.worktrees/` folder on a new `story/...` branch, and T3 starts a Claude Code thread there with a brief that holds the story, the repo policy and the working rules. The thread writes a failing test first, builds the change, opens one pull request and files follow-ups as issues under an epic.

A thread ends in one of three ways.

1. **Done.** The final message ends with this block, and the row reads "Says done" with a Settle button:

   ```text
   ____________________
   YOU CAN SETTLE THIS ISSUE NOW.
   ____________________
   ```

2. **A decision for you.** The thread asks a question. A thread you started by hand asks it live. A thread that autostart started writes each open question as a bullet under `## Parked` in the issue, adds the `needs-decision` label and ends. The row reads the question and carries the card. An answer moves the bullet to `## Answered` and removes the label.
3. **A wait.** The last line is one of seven forms, each starting `WAITING ON`:

| Line | Meaning |
| --- | --- |
| `WAITING ON CHECKS: <what> (<wake>)` | A command the thread started will finish, and its output is the next thing the thread reads. |
| `WAITING ON MERGE <ref>: <what>` | Another issue or pull request must merge first. The thread adds a `blocked_by` link, and the row reads blocked until the ref closes. |
| `WAITING ON #N` | Another issue or thread's pull request must close. The row restarts on that issue's own state. |
| `WAITING ON #children` | An epic's stories are all filed. Verify starts when the last child closes. |
| `WAITING ON OWNER: <step> (<why>)` | A step only you can take. |
| `WAITING ON PERSON @<login>: <what>` | Another person must answer or act. |
| `WAITING ON UNTIL <date>: <what>` | A date or time must pass. |

A thread that ends with no recognised line is nudged to end again, at most twice. The row reads "Ended, nudging" meanwhile.

## Row states

Each story, epic, pull request, and thread is a row. A row shows one state, and its primary button is the first button listed. The `⋯` menu on each row lists every button the row has, including Open issue, Open epic, Snooze, Close, Thread on this (a thread that picks its mode from the row: diagnose, design, or build), and Discuss in T3 (a read-only thread for questions before you decide).

### Story rows with no live thread

| Row reads | Meaning | Buttons |
| --- | --- | --- |
| `Ready` | The story has a Done-when and nothing blocks it. The dashboard adds a note when autostart is holding it (`autostart off`, `not approved`, `autostart paused`, `load hold`, `slots full`, or `hourly budget spent`). | Start, Snooze |
| `Draft: <problem>` | The `## Done when` section is missing or the lint found a problem. | Define, Snooze |
| `Repro: <detail>` | A story labelled `defect` has no failing-test comment yet. | Repro, Snooze |
| `Approve?` | The story waits for the `approved` label. | Approve |
| `<the question>` | A question or `## Parked` entry waits for you. | Answer, Answer with text |
| `Review` | The story has a `needs-review` marker or label. | Review |
| `Marked active, no thread` | A marker says active and no thread runs. | Start, Bind |
| `Thread says done` | A settled thread reported the Done-when holds. | Close |
| `Blocked on #N` | An open `blocked_by` link or marker holds the story. | Open blocker, Snooze |
| `Held: on-hold label, Held: <reason>` | The `on-hold` label or a marker holds the story. | Release |
| `Waiting on <reviewer>` | A policy hold waits for an outside reviewer. | Open PR, or Open issue when no pull request exists |
| `Held: filed by @<login>, waiting for a trusted login to add approved` | An untrusted author filed it. | Open issue |
| `Data problem` (for example `no epic`) | The issue's links or labels are inconsistent. | Fix |
| `Deferred until <date>` | A marker defers the story. | Undefer |
| `In review: PR #N` | An open pull request closes the story. | Open PR |
| `N items to accept` | The story closed with `owner:` items open. | Accept item, File follow-up |
| `Done, Merged` | The issue is closed. | Open issue, Reopen |

An annotation `stale` appears on a Ready, Blocked or answer row that nobody confirmed for `stale_after`. It changes no state or button; a thread started from the row gets a reconfirm brief.

### Thread rows

A story with a live or ended thread shows the thread's state in place of the story's.

| Row reads | Meaning | Buttons |
| --- | --- | --- |
| `Starting: <step>` | The worktree and thread are being created. | Open issue |
| `Starting: first reply` | T3 listed the thread and no reply came yet. | Open thread, Stop |
| `Working` | The thread is running. | Open thread, Stop, Reply |
| `Waiting on N subagents` | The thread delegated work. | Open thread, Stop, Reply |
| `Asking: <question>` | The thread asked you a live question. | Reply, Open thread, Stop |
| `Says done` | The thread ended with the settle block. | Settle, Open thread, Reply |
| `Asked: <question>` | The thread ended on a question. | Reply, Open thread, Settle |
| `Question cancelled` | The question was cancelled before an answer. | Resume |
| `Waiting on <what>, Blocked on <ref>, settling` | The thread ended on a `WAITING ON` line. | Open thread, or Open PR when it waits on a pull request |
| `Ended, nudging` | The thread ended with no recognised line. | Reply, Open thread, Settle |
| `Stopped without an ending` | The run stopped silently. | Reply, Open thread |
| `Run failed, interrupted, cancelled or rolled back` | T3 reports the run's status. | Start new, Open thread |
| `Worktree missing` | The thread's worktree is gone. | Restore, Retire |
| `Stalled: no first reply, Stalled: quiet` | No reply came, or the thread stayed quiet past `stall_limit`. | Reply, Open thread, Stop |
| `Start failed: <code>` | The launch failed (T3 unreachable, no T3 project, worktree error). | Retry, Dismiss |
| `Launch blocked` | A provider instance is disabled. | Open issue; Retry and Dismiss in the menu |

### Pull request and epic rows

| Row reads | Meaning | Buttons |
| --- | --- | --- |
| `Draft PR, Checks running` | Nothing to do yet. | Open PR |
| `Red: <reasons>` | Checks failed, the PR conflicts or changes were requested. | Fix, Open PR |
| `Review: <holds>` | A merge hold applies. | Review, Open PR; Merge, Mark reviewed and Close PR in the menu |
| `Auto-merges at <time>` | `auto_merge` is on and the window has not passed. | Open PR, Merge now |
| `Ready to merge` | Green, no hold, `auto_merge` off. | Merge, Open PR |
| `closing stories closed: close or reopen` | Every story the PR closes is already closed. | Close PR |
| `<n> open stories (epic)` | An epic with open children. | Thread on this, Snooze |
| `Proposed epic` | The epic has the `proposed` label. | Activate |
| `All stories closed (epic)` | Every child closed. | Verify |
