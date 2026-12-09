# producer: the GitHub readers, issue-body parsers and held-state helpers that feed the derivation

Paths: `src/producer/`
Size: 4821 source lines in 45 files across 7 subdirectories (`common` 1188 lines in 13 files, `issue-graph` 1226 in 6, `runtime` 691 in 9, `pr-graph` 581 in 3, `picker` 576 in 9, `work-graph` 312 in 3, `threads` 247 in 2); tests 35 unit files in `tests/unit/producer/`. Counting every test that imports `src/producer`: 79 unit files, 55 integration files, 0 contract files.

## Inputs

| Input | Format | Entry point |
|---|---|---|
| `gh api graphql` stdout for one repo's issues (30-day window, paged) | `GraphPageSchema` (zod, `src/producer/issue-graph/schema.ts:136`) | `parsePage` (`src/producer/issue-graph/fetch.ts:305`), driven by `fetchGraphAsync` (`:524`) |
| `gh api graphql` stdout for one repo's open PRs and branch heads | `PrNodeSchema` and rollup schemas (zod, `src/producer/pr-graph/fetch.ts:119`) | `fetchRepoWork` (`src/producer/pr-graph/fetch.ts:501`), `fetchPrWork` (`:541`), `fetchPrsWork` (`:563`) |
| One issue by number | `IssueReadPageSchema` (`src/producer/issue-graph/schema.ts:275`) | `fetchIssueAsync` (`src/producer/issue-graph/fetch.ts:597`) |
| ETag probes | `probePulls`, `probeChecks` (`src/producer/pr-graph/probe.ts:30,59`) | `src/producer/pr-graph/probe.ts` |
| Webhook delivery | `Delivery` (`src/ports/deliveries.ts:6`) | none (`createDeliveryInput` deleted in chore/docketship-audit-cleanup) |
| Issue body and comment text | strings | `parseIssueMarker` (`src/producer/common/issue-marker.ts:71`), `storyMarkerOf` (`src/producer/common/status-comment.ts:53`), `parseStatusComment` (`:41`), `normalizeIssueBody` (`src/core/issue-body.ts:32`), `extractMarkerRefs` (`src/producer/issue-graph/marker-refs.ts:26`) |
| Registry fields `stall_limit`, `stale_after`, `epic_stale_after` | strings like `3d`, `45` | `parseStallLimit` (`src/producer/common/stall-limit.ts:9`), `parseStaleAfter` (`src/producer/common/stale-after.ts:14`) |
| T3 SQLite file (CLI path only) | `T3Result` (`src/producer/common/t3db.ts:11`) | `readT3Threads` (`src/producer/common/t3db.ts:64`) |
| Transcript JSONL files | env `CONDUCTOR_TRANSCRIPT_ROOTS` through `ports().env.get` (`src/producer/threads/transcripts.ts:18`) | `readSession` (`src/producer/threads/transcripts.ts:112`) |
| `git` refs on disk | file reads | `readFirstRef` (`src/producer/picker/git-refs.ts:189`) |
| Updater state file `.updater-state.json` | `UpdaterState` (`src/producer/common/updater-state.ts:26`) | `readUpdaterState` (`:42`); no source reads `.updater-tick.json` |
| `picker.db` `snapshot` table | rows `source`, `taken_at`, `body` (DDL `src/producer/runtime/storage.ts:10`) | `openSnapshotStore` (`src/producer/runtime/storage.ts:125`); `explain-cli.ts:325` reads rows |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| One repo's issue graph and its fetch problems | `FetchResult` (`src/producer/issue-graph/fetch.ts:201`) holding `Graph` (`src/producer/issue-graph/schema.ts:218`) | `fetchGraphAsync` (`src/producer/issue-graph/fetch.ts:524`) |
| One repo's open PRs and branch heads | `RepoWork` (`src/producer/pr-graph/fetch.ts:68`), `RepoWorkHeld` (`:76`) | `fetchRepoWork` (`src/producer/pr-graph/fetch.ts:501`) |
| PR, env, epic and story nodes joined by edges | `WorkGraph` (`src/producer/work-graph/schema.ts:101`) | `buildWorkGraph` (`src/producer/work-graph/build.ts:158`) |
| Per-issue lane, reasons, epic number, ladder id, review items | `Classified[]` (`src/producer/issue-graph/schema.ts:233`) | `classify` (`src/producer/issue-graph/classify.ts:148`) |
| Story state with a reason | `StoryState` (`src/producer/common/story-state.ts:70`) | `storyState` (`:110`); `epicState` lives in `packages/core/src/epic-state.ts:50` (the `src/producer/common/epic-state.ts` copy was removed (deleted in #1828)) |
| Parsed marker | `Marker` fields in `core/model.ts:39` | `storyMarkerOf` (`src/producer/common/status-comment.ts:53`) |
| Planned issue writes (marker comment, status comment) | argv lists for `gh` | `planStatusWrite` (`src/producer/common/status-comment.ts:105`), `statusWriteCalls` (`src/producer/picker/issue-marker-write.ts:45`) |
| Issue writes performed | `gh` calls | `setStoryStatusAsync` (`src/producer/picker/issue-marker-write.ts:79`), `acceptReviewItem` (`src/producer/picker/review-actions.ts:31`), `fileFollowUpStory` (`src/producer/picker/review-actions.ts:70`) |
| Updater record | JSON file | `writeUpdaterState` (`src/producer/common/updater-state.ts:64`), called by `launchd/update.ts` |
| Terminal report of threads | text | `renderRows` (`src/producer/threads/report.ts:67`), called by `src/cli/commands/threads-cli.ts` |

## Formats

| Type | Defined at | Runtime schema on read |
|---|---|---|
| `Graph`, `GraphIssue` | `src/producer/issue-graph/schema.ts:181,153` | Built from zod-parsed pages (`GraphPageSchema`, `:136`); the `Graph` itself is unchecked. |
| `OpenPr`, `RepoWork` | `src/producer/pr-graph/fetch.ts:14,68` | `PrNodeSchema` zod before `toOpenPr` (`:363`). |
| `PrNode`, `StoryNode`, `EpicNode`, `EnvNode`, `ThreadNode`, `WorkGraphNode` | `src/producer/work-graph/schema.ts:28,16,9,85` | None. |
| Held issue and PR records | `OpenPrSchema`, `GraphIssueSchema` (`src/producer/runtime/held-store.ts`) | zod, validated by the picker mirror adapter (`src/github-mirror/adapters/picker.ts`). |
| `Classified` | `src/producer/issue-graph/schema.ts:233` | None. |
| `UpdaterState` | `src/producer/common/updater-state.ts:30` | Hand-written check in `readUpdaterState` (`:42`). |
| `ActionTarget` (imported from shell) | `packages/hub/src/rows/action-target.ts:27` | None. |

Types defined more than once. `OpenPr` (`pr-graph/fetch.ts:14`), `PrNode` (`work-graph/schema.ts:28`) and `PrSnapshot` (`core/model.ts:120`) carry the same open-PR fields and are copied field by field (`src/producer/work-graph/build.ts:128-132`, `packages/hub/src/github-read/github-source.ts:304-419`). `Lane` `src/producer/issue-graph/schema.ts:10` names issue lanes; `Lane` `src/model-select/types.ts:16` names provider lanes. `FetchResult` `src/producer/issue-graph/fetch.ts:202` has a sync and an async producer (`fetchGraph` and `fetchGraphAsync`, `src/producer/issue-graph/fetch.ts:524,571`) sharing one `pager`.

## Depends on, used by

- Imports from: `core` (11 import lines), `ports` (9), `util` (7), `registry`, `issue-ref`, `t3`, `github-app`, `verify`, and `packages/hub/src/rows` (a type import of `ActionTarget` in `src/producer/picker/review-actions.ts:7`), which points from producer into the hub. For `core`, an example is `src/producer/runtime/held-store.ts:10`, which imports `core/automation.js`.
- Imported by: 83 files outside `src/producer` (`rg -l "from '(\.\./)*(\./)?(src/)?producer/"` over `src` and `packages/*/src`). Per subdirectory (files outside it): `issue-graph` 36, `common` 35, `picker` 31, `runtime` 17, `pr-graph` 9, `work-graph` 3, `threads` 3. Importers include 25 files at the `src/` root (for example `src/cli/commands/audit-cli.ts`, `src/cli/commands/doctor-cli.ts`, `src/cli/commands/issue-status-cli.ts`), 25 in `packages/hub/src`, 9 in `packages/agent/src`, `src/github-mirror`, `src/github-app`, `src/t3`, `src/core`.

## Documented

| Document | Matches the code? |
|---|---|
| `reqts/pr-graph-fetch.md` (58 lines) | Cited from `src/producer/pr-graph/`. Not diffed line by line. |
| `reqts/live-2-etag-polling.md` (48 lines) | Cited by `src/producer/runtime/held-store.ts:1`. Not diffed line by line. |
| `reqts/story-states.md:17` | Claims "Every producer path calls `storyState`; none re-derives the mapping". `src/core/facts.ts:107-123` and `packages/hub/src/rows/action-target.ts:110-130` re-derive it. Drifted. |
| `reqts/inbox-9-epic-states.md:13` | Describes epic states. `epicState` lives in `packages/core/src/epic-state.ts:50`, exported at `packages/core/src/index.ts:8`; the `src/producer/common/epic-state.ts` copy was removed (deleted in #1828). |
| `reqts/inbox-5-stale.md` | Describes `staleIfOld` (`src/producer/common/story-state.ts:88`). The production stale rule runs in `src/core/facts.ts:127`. |
| `src/producer/issue-graph/schema.ts:1,185` | Cites "claude-conductor (retired) issue-graph.md". The cited document is not in this repo. |
| `src/producer/runtime/storage.ts:1-3` | Cites `daemon/src/storage.ts (PICKOWN-3)` and `conductord`'s `conductor.db`. Neither exists here. |
| `packages/hub/src/github-read/github-source.ts:2-3` | Say "shadow run" and "shadow log"; no shadow code remains (`rg -i shadow src/server src/core` returns 0 lines for the run itself). |

## Clarity

Grade 2 of 5.

- The directory name `producer` covers four jobs: GitHub fetching (`issue-graph/fetch.ts`, `pr-graph/fetch.ts`), text parsing (`common/issue-marker.ts`, `common/issue-body.ts`, `common/status-comment.ts`), a second state machine (`common/story-state.ts`, `common/epic-state.ts`, `issue-graph/classify.ts`), and unrelated plumbing (`common/updater-state.ts`, `common/git.ts`, `common/t3db.ts`, `picker/`, `threads/`). `common/` is the largest subdirectory by file count (13).
- `picker/` holds GitHub writers (`issue-marker-write.ts`, `review-actions.ts`), a git ref reader (`git-refs.ts`) and a T3 reader (`push.ts`). The name says "picker page"; none of the files renders a page.
- `src/producer/issue-graph/classify.ts` (283 lines) returns a lane and a `Reason[]` per issue. Production reads `reasons`, `epic`, `ladderId` and `reviewItems`; `rg "\.lane\b"` finds no reader (`classify.ts:188,302` set it).
- `src/producer/issue-graph/fetch.ts` (452 lines) holds a `gh` port factory (`:69`), a module singleton `ghPort` (`:93`), a pager, and sync and async twins (`:350,384`). Two other files default a parameter to `ghPort` (`src/producer/picker/review-actions.ts:74`, `src/producer/picker/issue-marker-write.ts:71`).
- `src/producer/pr-graph/fetch.ts:173` (`mapChecks`) and `:173-184` decide check outcome. `src/core/checks.ts:1` says that decision lives "here and nowhere else".
- Regex parsing of prose: `src/core/issue-body.ts:20`, `src/producer/issue-graph/classify.ts:33`, `src/producer/picker/action.ts:36-63` (question extraction).
- Two `deferredEnd` functions (`src/producer/common/story-state.ts:84`, `packages/core/src/story-rows.ts:62`) with the same body.
- Test-mode branches: 0 matches for `process.env` and `VITEST`. Ambient `ports()` calls: 14 in 6 files (`src/producer/issue-graph/classify.ts:168`, `src/producer/issue-graph/fetch.ts:75,83,88,351,385`, `src/producer/common/git.ts:51,64,74`, `src/producer/runtime/clock.ts:8-9`, `src/producer/runtime/storage.ts:127`, `src/producer/threads/transcripts.ts:18`). A default `now = new Date(ports().clock.now())` sits in two public signatures (`fetch.ts:340,374`).

## Tests

Boundary tests (feed recorded GitHub JSON, assert the parsed output): `tests/unit/producer/issue-graph/fetch.test.ts` (30.3K), `tests/unit/producer/pr-graph/fetch.test.ts` (37.1K), `tests/unit/producer/pr-graph/large-repo-fixture.test.ts`, `tests/unit/producer/issue-graph/classify.test.ts` (31.5K), `tests/unit/producer/work-graph/build.test.ts`. These call the fetchers with a fake `gh` port and assert the returned graph.

Internals: `tests/unit/producer/issue-graph/classify.test.ts` and `tests/unit/producer/issue-graph/fetch.test.ts` use `toHaveBeenCalledTimes` or `mock.calls` (2 of the 12 files in the three dirs that do).

Prune candidates:

| Test | Reason |
|---|---|
| `tests/unit/producer/common/snooze.test.ts` (deleted in #1828) | Tested `parseSnooze`, `snoozeLine`, `snoozeStatus`, `isSnoozed`, which had 0 production callers. |
| `tests/unit/producer/common/epic-state.test.ts` (deleted in #1828) | Tested `epicState` in `src/producer/common/epic-state.ts`, which had 0 production callers. |
| `fetchAllRepoWork` and `reposFromRegistry` cases in `tests/unit/producer/pr-graph/fetch.test.ts` | Both functions have 0 callers in `src/`. |
| `resolveWatchedBranchFast` cases in `tests/unit/producer/picker/git-refs.git.test.ts` | 0 callers in `src/`. |
| `projectsWithVision` cases in `tests/unit/producer/picker/push.test.ts` | 0 callers in `src/`. |
| `addThread` cases in `tests/unit/producer/work-graph/build.test.ts` | The thread branch never runs in production. |

## Lean-down

| Candidate | Search that shows no live caller, or the blocker |
|---|---|
| `src/producer/common/snooze.ts` (89 lines) (deleted in #1828) | `grep -rlw parseSnooze src` returned only its own file. `tools/conductor/core/snooze.ts` is a separate copy. |
| `src/producer/common/epic-state.ts` (87 lines) (deleted in #1828) | `grep -rlw epicState src` returned its own file and a comment in `option-status.ts`. |
| `resolveWatchedBranchFast` (`src/producer/picker/git-refs.ts`), `projectsWithVision` (`src/producer/picker/push.ts`) (deleted in #1828) | Each had 1 occurrence in `src/`. |
| `Classified.lane` and the lane grouping (`src/producer/issue-graph/classify.ts:284-297`), and the `storyState` call at `src/producer/issue-graph/classify.ts:275` | The `markerState` result feeds only the `waiting` reasons. `core/facts.ts` decides deferred and blocked again. Replace by emitting the finding reasons directly. |
| `storyFromBranch` (`src/producer/threads/report.ts:10`) vs `storyIdFromBranch` (`src/producer/work-graph/build.ts:62`) | Two regexes for one branch rule. |
| Exports used only inside their file (35 functions or constants, listed in `derivation-pipeline.md`) | Unexport. |

## Questions for James

- Does `classify` shrink to the finding reasons, ladder ids and review items, with the lane and `storyState` removed?
- Does the `producer` directory split into `readers/` (GitHub fetch), `parsers/` (marker and body text) and a `picker/` that moves to the server, before 1.0?
