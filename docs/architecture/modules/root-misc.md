# root-misc: the 27 `src/*.ts` files and 3 files in `src/activity/`, `src/util/` that no other module doc names

Paths: `src/github-writes/activate.ts`, `src/cli/commands/bind-cli.ts`, `src/cli/commands/body-template-cli.ts`, `src/build-id.ts`, `src/cli/commands/doctor-cli.ts`, `src/github-writes/epic-id-sync.ts`, `src/cli/commands/explain-cli.ts`, `src/github-writes/issue-actions.ts`, `src/github-writes/issue-form.ts`, `src/github-writes/issue-ref.ts`, `src/cli/commands/issue-status-cli.ts`, `src/github-writes/label-sync.ts`, `src/github-writes/marker-sync.ts`, `src/github-writes/merge-pr.ts`, `src/cli/commands/mirror-sync-cli.ts`, `src/github-writes/post-merge.ts`, `src/config/project-path.ts`, `src/cli/commands/story-related-cli.ts`, `src/github-writes/story-writes.ts`, `src/launch/thread-context.ts`, `src/state/thread-record.ts`, `src/cli/commands/threads-cli.ts`, `src/cli/commands/verify-live.ts`, `src/version.ts`, `src/templates/view-ops.ts`, `src/cli/commands/worktree-cleanup-cli.ts`, `src/launch/worktree.ts`, `src/activity/`, `src/util/`
Size: 3916 source lines in 30 files (27 root files 3791 by `wc -l`, `activity` 71, `util` 54); tests: counted per file in the table (test and script files importing the module).
Measured: 2026-11-10 at `a88bbd0be`: the line counts and importer counts in "File table", and the test-file counts in the paragraph that starts "Test-file counts are per module". The "Imported by" list, the purposes and the lean-down table were not re-read.

How the set was found: `src/` holds 81 root `.ts` files. A shell loop kept a root file in this set when no `Paths:` line of a doc in `docs/architecture/modules/` names it (the 17 existing docs) and no assigned file of the new docs `policy`, `model-select`, `limits-budget`, `audit-verify`, `onboard`, `sandbox-swarm` or `cli` names it. Of the 81 files, 18 belong to those new docs, 28 to the existing docs, and 35 are here. PR #2850 (#2368) then deleted `clones.ts`, `dev.ts`, `drain.ts`, `view-routes.ts` and `activity/activity.ts` and added `view-ops.ts` and `activity/sample.ts`; the rest of this doc counts 32 files.

## Inputs

| Input | Format | Entry point |
|---|---|---|
| `docketship <name>` argv for 10 handler files here (`bind`, `body-template`, `doctor`, `explain`, `issue-status`, `mirror`, `story`, `threads`, `verify-live`, `worktree-cleanup`) | string arrays; see `docs/architecture/modules/cli.md` table | `*Main` functions, lines in the cli.md table |
| Row action clicks (merge, mark reviewed, release, undefer, reopen, close) | `ActionTarget` from `src/core/` | `src/github-writes/merge-pr.ts`, `src/github-writes/story-writes.ts`, `src/github-writes/issue-actions.ts:14` (`closeIssue`) |
| GitHub webhook and poll reads (repository rename, issue label and marker drift) | `gh` JSON through `GitHubPort` | `src/github-writes/label-sync.ts`, `src/github-writes/marker-sync.ts`, `src/github-writes/epic-id-sync.ts` |
| Hub and agent lifecycle (SIGTERM, merged PR) | signals, store claims | `packages/hub/src/cli-main.ts:18`, `packages/agent/src/cli-main.ts:20`, `src/github-writes/post-merge.ts` |
| Build-time constants `__PICKER_BUILD_ID__`, `__PICKER_VERSION__` | tsup `define` | `src/version.ts`, `src/build-id.ts` |
| Shared state store records for thread ownership | `ThreadRecord` in the state store | `src/state/thread-record.ts` |
| Activity samples (once a minute) | State store log `activity` | `src/activity/sample.ts` (`sampleActivity` `:27`, called by the agent at `packages/agent/src/samplers.ts:54`) |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| `gh` writes: labels, status comments, merges, issue close, issue create | `gh` argv | `src/github-writes/merge-pr.ts`, `src/github-writes/activate.ts`, `src/github-writes/story-writes.ts`, `src/github-writes/issue-actions.ts`, `src/github-writes/label-sync.ts`, `src/github-writes/marker-sync.ts` |
| Git worktree create, remove, clean | `git` argv through `ports().git` | `src/cli/commands/worktree-cleanup-cli.ts` |
| Post-merge proof (done-check at the merge sha, verify-live) | commit status, comment | `src/github-writes/post-merge.ts`, `src/cli/commands/verify-live.ts:231` |
| Stdout text from CLI handlers | text | the 10 handler files |
| HTTP routes `/api/views`, `/api/system/activity` | JSON | `createViewOps` `src/templates/view-ops.ts`, served by the hub's views service (`packages/hub/src/settings-card-services.ts:334`, `packages/hub/openapi.yaml:16240`); `readActivity` `src/activity/sample.ts:57`, served by the hub's `activity` service (`packages/hub/src/frame-samples.ts:99`, `packages/hub/openapi.yaml:7152`) |
| Thread records and activity entries in the state store | JSON | `src/state/thread-record.ts`, `src/activity/sample.ts` |

## Formats

Types defined in this set and whether a runtime schema checks them at the boundary.

| Type | Defined | Runtime check |
|---|---|---|
| `IssueActionInput` | `src/github-writes/issue-actions.ts:6` | none |
| `ThreadRecordStore`, `ThreadRecordPublisher` | `src/state/thread-record.ts` | zod imported at `:5` |
| `ActivityEntry`, `ThreadSeen` | `src/activity/sample.ts:14,9` | none |
| `MarkerFix`, `MarkerSync` | `src/github-writes/marker-sync.ts` | none |

A second gh wrapper, `ghCommandPort` with `GhCommandError` in `src/github-writes/issue-actions.ts`, was deleted in chore/docketship-audit-cleanup (no source file called it). `GhError` (`src/producer/issue-graph/fetch.ts:42`, `ghPort` `src/producer/issue-graph/fetch.ts:97` named in 19 files of `src` and `packages`, by `rg -lw ghPort src packages`) wraps `ports().github.run` with a timeout and a stderr-carrying error.

## Depends on, used by

- Imports from: `ports`, `core`, `producer`, `state`, `launch`, `config`, `registry`, `t3`, `util`.
- Imported by: `packages/hub/src` (`automation-github`, `automation/github-effects`, `automation/perform`, `row-github-verbs`, `ledger-sync`, `settings-card-services`, `serve-live`), `packages/agent/src` (`sweeps`), `src/launch/start.ts`, `src/cli/commands/body-template-cli.ts`, `cli/commands`. The per-file counts in the table were measured on the first pass and not refreshed.

## Documented

| File group | Doc |
|---|---|
| `merge-pr`, `post-merge` | `reqts/inbox-7-merge-button.md`, `reqts/merge-lane.md` |
| `marker-sync`, `label-sync` | `reqts/marker-sync.md`, `reqts/parked-answered.md` |
| `thread-record`, `thread-context` | `reqts/team-3-thread-records.md`, `reqts/team-5-pr-thread-records.md` |
| `view-ops`, `issue-form`, `body-template-cli` | `reqts/views.md`, `reqts/views-3-repo-templates.md`, `reqts/views-4-body-templates.md` |
| `activate`, `story-writes`, `issue-actions` | `reqts/row-lifecycle.md` section 5.1 (cited in `src/github-writes/story-writes.ts:1`), `reqts/delete-ladder-readers.md` (retired) |
| `project-path` | None; the header at `src/config/project-path.ts:1` says it moved out of the options schema. |
| `epic-id-sync`, `verify-live`, `worktree` | No dedicated `reqts/` file; code headers cite `docketship#433`, `#1120`, `#1494`, `PICKER-93`, `#517`. |
| `src/activity/`, `src/util/` | None. |

## Clarity

Grade 3.

- 82 files sit loose in `src/` (`ls src/*.ts | wc -l`); the `src map` in `CLAUDE.md` says to run `ls src` instead of trusting it.
- Three `*-sync` files (`label-sync.ts`, `marker-sync.ts`, `epic-id-sync.ts`) are reconciliation jobs with no shared folder. `packages/hub/src/automation-github.ts` calls `label-sync.ts` and `epic-id-sync.ts`.
- `src/launch/worktree.ts` (530 lines) belongs to `src/launch/` by use (`src/launch/start.ts`, `src/launch/fix-thread.ts`, `src/launch/ledger.ts`, `src/launch/shared-ledger.ts`) and sits at the root.
- `src/state/thread-record.ts` (192 lines) is a state-store record type, imported by `packages/hub/src/ledger-sync.ts` only, and sits beside `src/state/`.
- Six handler files mix library functions and a `*Main`: `src/cli/commands/worktree-cleanup-cli.ts` holds the sweep that the agent's sweeps also run (`cleanupFinishedWorktrees`, called by `src/launch/worktree-sweeps.ts:56`), so a "cli" file is a library for the agent.
- `src/cli/commands/issue-status-cli.ts:1` and `src/cli/commands/bind-cli.ts:2` cite claude-conductor, which the memory notes mark retired.

## Tests

Test-file counts are per module in the table (the script described under "File table"). Boundary-heavy: `worktree` (31 files import it), `merge-pr` (6), `verify-live` (5), `issue-status-cli` (4), `marker-sync` (3). Single-test files: `ladder-migrate`, `migrate-overrides`, `push-timing`, `derive-p90`, `doctor-cli`, `threads-cli`, `mirror-sync-cli`, `story-related-cli`, `body-template-cli`, `bind-cli`. Files with 0 test importers on 2026-11-10: `src/github-writes/activate.ts`, `src/github-writes/issue-form.ts` and `src/config/project-path.ts` (counted by the script in "File table"; on the first pass `src/github-writes/issue-form.ts` and `src/version.ts` were the zero cases; `src/dev.ts`, `src/drain.ts`, `src/clones.ts` and `src/view-routes.ts` were on the list (deleted in #2368)).

## Lean-down

Evidence for each deletion or merge is in the table's Note column. Summary:

| Candidate | Evidence |
|---|---|
| `issue-form.ts` (44) into `body-template-cli.ts` | 1 importer (`body-template-cli.ts`). |
| `story-writes.ts` (41) into `issue-actions.ts` | 1 importer (`packages/hub/src/row-github-verbs.ts`); both hold row-action `gh` writes. |
| `ghCommandPort` in `issue-actions.ts` (deleted in chore/docketship-audit-cleanup) | Was a second `gh` wrapper next to `ghPort`. |

## Questions for James

- Should `worktree.ts` and `thread-record.ts` move into `launch/` and `state/`?
- Should the four reconciliation jobs share one folder?

## File table

Importers: `src` = distinct files under `src/` and `packages/*/src/` that name the file in a relative import specifier (self excluded, type imports count). Tests = files under `tests/`, `scripts/`, `relay/src/`, `hooks/` and `packages/*/scripts/` that do the same. Lines are `wc -l`. Measured 2026-11-10 at `a88bbd0be`, with a Node script (not committed) that resolves each quoted `./` or `../` specifier to a repo path. Before #2368, `src` counted `src/` files only; the importers that moved into `packages/` made most of those counts too low. Zero-importer files are flagged.

| File | Lines | Purpose | Importers src / tests | Note |
|---|---|---|---|---|
| `src/github-writes/activate.ts` | 21 | Moves a proposed epic to `active` (label, then status comment) | 1 / 0 | keep |
| `src/cli/commands/bind-cli.ts` | 58 | `docketship bind`: POST `/api/rows/bindings` to the hub | 1 / 1 | keep; invoked by `commands/next.md:12` (deleted in chore/docketship-audit-cleanup) |
| `src/cli/commands/body-template-cli.ts` | 111 | `docketship body-template`: prints the story, epic or PR skeleton | 1 / 1 | keep; invoked by briefs |
| `src/build-id.ts` | 41 | Short SHA and tag stamped into the bundle | 0 / 1 | keep; zero `src` importers, `tsup.config.ts:4` imports it |
| `src/cli/commands/doctor-cli.ts` | 137 | `docketship doctor`: verifies each registry tracker token | 1 / 1 | keep; no script invoker |
| `src/github-writes/epic-id-sync.ts` | 98 | Keeps an epic's short code stable across title edits | 1 / 1 | merge candidate with the other `*-sync` files |
| `src/cli/commands/explain-cli.ts` | 404 | `docketship explain`: one row's history from records | 1 / 2 | keep; largest root CLI; no script invoker |
| `src/github-writes/issue-actions.ts` | 18 | `closeIssue` | 2 / 2 | merge candidate with `story-writes.ts` |
| `src/github-writes/issue-form.ts` | 44 | Turns an issue-form YAML into a markdown skeleton | 1 / 0 | merge into `body-template-cli.ts` |
| `src/github-writes/issue-ref.ts` | 39 | Issue URL shapes, one name per anchoring | 13 / 2 | keep |
| `src/cli/commands/issue-status-cli.ts` | 211 | `docketship issue-status`: `gh` status write plus hub report | 1 / 4 | keep; invoked by briefs |
| `src/github-writes/label-sync.ts` | 152 | Removes `needs-decision` once every parked bullet is answered | 1 / 1 | keep |
| `src/github-writes/marker-sync.ts` | 146 | Corrects a stale `active` marker on a closed issue | 4 / 3 | keep |
| `src/github-writes/merge-pr.ts` | 255 | Merge and Mark reviewed buttons of a PR row | 3 / 6 | keep |
| `src/cli/commands/mirror-sync-cli.ts` | 60 | `docketship mirror sync` | 1 / 1 | keep |
| `src/github-writes/post-merge.ts` | 212 | Proves a merge at its merge commit in the hub | 3 / 3 | keep |
| `src/config/project-path.ts` | 15 | Project path normalisation shared by routes, config and page | 16 / 0 | keep; candidate to move to `util/` |
| `src/cli/commands/story-edges-cli.ts` | 128 | `docketship story edges`: each open `blocked_by` link, marked when its stories share no path | 1 / 0 | keep; no script invoker |
| `src/github-writes/story-pr.ts` | 9 | Which PR is a story's own, and which paths a changed file falls under | 2 / 0 | keep |
| `src/cli/commands/story-related-cli.ts` | 132 | `docketship story related` | 1 / 1 | keep; invoked by briefs |
| `src/github-writes/story-writes.ts` | 41 | Release, Undefer, Reopen: one `gh` write each | 1 / 1 | merge into `issue-actions.ts` |
| `src/launch/thread-context.ts` | 10 | The `ThreadContext` interface: which thread worked on which row, joined with T3 | 1 / 1 | keep |
| `src/state/thread-record.ts` | 192 | Thread ownership records in the shared state store | 1 / 3 | keep; move beside `state/` |
| `src/cli/commands/threads-cli.ts` | 65 | `docketship threads`: live T3 threads with stall flags | 1 / 1 | keep; no script invoker |
| `src/cli/commands/verify-live.ts` | 277 | `docketship verify-live`: live build matches a merge sha | 1 / 5 | keep |
| `src/version.ts` | 14 | `PICKER_VERSION` and `BUILD_ID` from tsup `define` | 4 / 1 | keep |
| `src/templates/view-ops.ts` | 102 | Saved views: list, save, remove and publish over the two config layers, without a web framework | 5 / 2 | keep |
| `src/cli/commands/worktree-cleanup-cli.ts` | 341 | `docketship worktree-cleanup` and the agent's sweep | 4 / 3 | keep; split the sweep from the CLI |
| `src/launch/worktree.ts` | 530 | Worktree names, base ref choice, create, remove, cleanup | 9 / 31 | keep; move into `src/launch/` |
| `src/activity/sample.ts` | 71 | Once-a-minute activity stream samples (pure parts) and the stream reader behind `/api/system/activity` | 2 / 1 | keep |
| `src/util/errors.ts` | 28 | `errorMessage` (also shipped into worker source) | 125 / 2 | keep |

Root files with zero `src` importers: `src/build-id.ts` (imported by `tsup.config.ts:4`), a build entry that is not dead code.
