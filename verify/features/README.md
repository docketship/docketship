# Docketship feature map

An index of the picker's user-facing features, one file each, so an agent can search the map and drive from it. Source: `docs/analysis/2026-10-27-verification-lessons.md` §3.

Every feature file carries the same six sections, after pstack's four plus Journeys and End state:

- **Sub-features** — what splits out of this feature.
- **How to get to it (user's view)** — where a person clicks or what they open.
- **Driving it with `docketship drive`** — the commands a script runs to reach it.
- **Journeys** (`## Journeys`) — the read-only checks `docketship verify-live` runs against the live picker for a story's `journey: <feature>/<name>` Done-when item. One bullet per journey, `- <name>: <check>; <check>`, with checks `rows >= N`, `banner none`, `section <name>` and `action <op>`. The grammar has no click step, so a journey cannot write to the live picker; `src/verify/journeys.ts` rejects any other step.
- **End state** — the observable that proves the feature works.
- **Gotchas** — what breaks, stalls or misleads.

A `## Covers` section names the row actions and CLI subcommands the file documents; the guard test (`tests/unit/feature-map-guard.test.ts`) fails when an action in `ACTION_SPEC` (`src/core/action-spec.ts`) or a subcommand in the `COMMANDS` table (`src/cli/commands.ts`) is covered by no file and named by no entry in `unmapped.json`. The allowlist only shrinks: an entry that names nothing real fails the guard.

## Features

| File | Feature |
|---|---|
| [work-graph.md](work-graph.md) | Read the work graph: every story, epic and PR as a row with a state |
| [start-thread.md](start-thread.md) | Start a thread on a row (Start, Retry, Review, Define, Repro, Verify, Unblock, Fix, Thread on this, Bind, Cancel) |
| [talk-to-thread.md](talk-to-thread.md) | Talk to a thread (Answer, Answer with text, Reply, Resume) |
| [steer-thread.md](steer-thread.md) | Steer a running thread (Stop, Settle, Open thread) |
| [triage-rows.md](triage-rows.md) | Triage rows (Snooze, Close, Reopen, Activate, Release, Undefer, Dismiss, Restore, Retire, Merge, Mark reviewed, Approve, Accept item, File follow-up) |
| [health-banner.md](health-banner.md) | The degraded-environment banner when a T3 is unreachable |
| [sandbox-drive.md](sandbox-drive.md) | The sandbox and the drive commands that script the page |
| [hub-cli.md](hub-cli.md) | The rebuild hub's CLI and sandbox: hub serve, agent run, hub sandbox, hub get, hub call |
| [gh-cli.md](gh-cli.md) | GitHub reads and App tokens through the hub: gh get, gh-token |
| [body-edit.md](body-edit.md) | Edit an issue or PR body by one named change and keep another writer's edit: `body-edit` |
| [agent-cli.md](agent-cli.md) | The thread-side commands: doctor, mirror sync, story related, raptor candidates |
| [join-cli.md](join-cli.md) | Join a machine to the hub: the setup page's pairing code and `docketship join <code>` |
| [setup-cli.md](setup-cli.md) | Install the hub and an agent on this machine with `npx docketship setup` |
| [uninstall-cli.md](uninstall-cli.md) | Add docketship's Claude hooks after a diff and remove everything docketship installed: `hooks install`, `hooks uninstall`, `uninstall` |
| [card-audit.md](card-audit.md) | Screenshot and grade every Needs-you card against the visual rubric: `card-audit snapshot`, `card-audit grade` |
| [verify-daily.md](verify-daily.md) | The daily pass that drives every feature above on the develop head and reports into the audit digest |
