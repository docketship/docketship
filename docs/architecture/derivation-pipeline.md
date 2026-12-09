# Derivation pipeline: raw GitHub and T3 inputs to the hub's `/api/rows` payload

Every `file:line` below comes from the worktree at branch `story/architecture-review`, read on 2026-11-03. Status, 2026-11-10: #2368 deleted `src/shell/` (deleted in #2368) after its files moved to `packages/hub/src/github-read/`, `packages/hub/src/rows/` and `packages/agent/src/source/` (`git log --follow` shows each as a rename), and the paths below name the new homes; line numbers and counts that no row restates date from 2026-11-03. Modules: [core](modules/core.md), [producer](modules/producer.md), [hub](modules/hub.md), [agent](modules/agent.md).

## Data shapes

Each node is one named TypeScript type. Each edge label names the function that converts one shape into the next. The pipeline runs in three bands: read (producer sources and the hub and agent sources), derive (`src/core/`), present (`packages/hub/src/rows/page-rows.ts`).

```mermaid
flowchart TD
  subgraph GH["GitHub read"]
    GP["GraphPage (zod)<br/>producer/issue-graph/schema.ts:128"]
    RI["RawIssue (zod)<br/>producer/issue-graph/schema.ts:110"]
    GI["GraphIssue<br/>producer/issue-graph/schema.ts:150"]
    G["Graph<br/>producer/issue-graph/schema.ts:178"]
    PN["PrNode (zod infer)<br/>producer/pr-graph/fetch.ts:170"]
    OP["OpenPr<br/>producer/pr-graph/fetch.ts:14"]
    RW["RepoWork<br/>producer/pr-graph/fetch.ts:68"]
    WG["WorkGraph<br/>producer/work-graph/schema.ts:98"]
    CL["Classified<br/>producer/issue-graph/schema.ts:211"]
    MK["Marker<br/>core/model.ts:39"]
    RP["Report<br/>core/model.ts:441"]
    IF["IssueFacts<br/>core/model.ts:52"]
    PS["PrSnapshot<br/>core/model.ts:118"]
    ES["EnvSnapshot<br/>core/model.ts:154"]
    GS["GithubSnapshot<br/>core/model.ts:162"]
  end
  subgraph T3["T3 read"]
    RT["RawThread<br/>packages/agent/src/source/t3-source.ts:57"]
    TF["ThreadFacts (zod)<br/>core/model.ts:706"]
    TS["T3Snapshot<br/>core/model.ts:221"]
  end
  subgraph ST["Stored state"]
    LR["LaunchRecord / AutomationRecord / SnoozeRecord (zod)<br/>core/model.ts:737, 736, 744"]
    LS["LedgerSnapshot<br/>core/model.ts:286"]
    RPOL["RepoPolicy<br/>core/model.ts:296"]
    PO["PolicySnapshot<br/>core/model.ts:315"]
    RSHA["reviewed sha: string or null<br/>src/state/reviewed-store.ts via deps.reviewedSha"]
  end
  subgraph DR["Derive (src/core)"]
    SRC["Sources<br/>core/model.ts:362"]
    FA["Facts = Disposition or PrFacts or EnvFacts<br/>core/model.ts:409"]
    BT["Map of SubjectKey to ThreadFacts[]<br/>core/work.ts:113"]
    WK["Work (with Ending)<br/>core/model.ts:468, 449"]
    RS["RowState<br/>core/model.ts:482"]
    PR["Presentation + PresentAnnotations<br/>core/model.ts:516, 520"]
    ROW["Row<br/>core/model.ts:547"]
    DRW["DerivedRows<br/>core/derive.ts:61"]
  end
  subgraph PG["Present (packages/hub/src/rows)"]
    PROW["PageRow<br/>src/core/page-rows-types.ts:17"]
    PH["PageHealth<br/>src/core/page-rows-types.ts:100"]
    PAY["PageRowsPayload<br/>src/core/page-rows-types.ts:124"]
    API["hub GET /api/rows<br/>packages/hub/src/rows-service.ts"]
  end

  GP -- "pager().ingest, producer/issue-graph/fetch.ts:212" --> RI
  RI -- "flatten, producer/issue-graph/fetch.ts:178" --> GI
  GI -- "fetchGraphAsync, producer/issue-graph/fetch.ts:374" --> G
  PN -- "toOpenPr, producer/pr-graph/fetch.ts:372" --> OP
  OP -- "fetchRepoWork, producer/pr-graph/fetch.ts:510" --> RW
  G -- "buildWorkGraph, producer/work-graph/build.ts:158" --> WG
  RW -- "buildWorkGraph, producer/work-graph/build.ts:158" --> WG
  G -- "classify, producer/issue-graph/classify.ts:154" --> CL
  CL -. "reasons and epic only, packages/hub/src/github-read/github-source.ts:223" .-> IF
  G -- "markerOf, src/producer/issue-graph/comment-facts.ts:13" --> MK
  G -- "reportOf, src/producer/issue-graph/comment-facts.ts:55" --> RP
  MK --> IF
  RP --> IF
  G -- "issueFactsFromGraph, packages/hub/src/github-read/github-source.ts:219" --> IF
  WG -- "prSnapshotsFromWorkGraph, packages/hub/src/github-read/github-source.ts:287" --> PS
  WG -- "prSnapshotsFromWorkGraph, packages/hub/src/github-read/github-source.ts:287" --> ES
  RSHA -- "steps(), packages/hub/src/github-read/github-source.ts:545" --> PS
  IF -- "createGithubSource().steps, packages/hub/src/github-read/github-source.ts:545" --> GS
  PS -- "createGithubSource().steps, packages/hub/src/github-read/github-source.ts:545" --> GS
  ES -- "createGithubSource().steps, packages/hub/src/github-read/github-source.ts:545" --> GS

  RT -- "parseThreads, packages/agent/src/source/t3-source.ts:425 (decodeThreadFacts, t3/thread-facts-decode.ts)" --> TF
  TF -- "createT3WorkerSource().snapshot, packages/agent/src/source/t3-source.ts:521" --> TS

  LR -- "readLedger, packages/agent/src/source/ledger.ts:72" --> LS
  RPOL -- "createPolicySource().snapshot, packages/hub/src/github-read/policy-source.ts:50" --> PO

  GS -- "publish, packages/hub/src/automation/derive.ts:162 (deleted in #4459)" --> SRC
  TS -- "publish, packages/hub/src/automation/derive.ts:162 (deleted in #4459)" --> SRC
  LS -- "publish, packages/hub/src/automation/derive.ts:162 (deleted in #4459)" --> SRC
  PO -- "publish, packages/hub/src/automation/derive.ts:162 (deleted in #4459)" --> SRC
  SRC -- "deriveRowsSteps, core/derive.ts:156" --> DRW
  SRC -- "storyFacts core/facts.ts:129, epicFacts :148, prFacts :273, envFacts :295" --> FA
  TS -- "bind, core/work.ts:113" --> BT
  BT -- "work, core/work.ts:479" --> WK
  WK -- "stateOf, core/derive.ts:128" --> RS
  FA -- "stateOf, core/derive.ts:128" --> RS
  RS -- "present, core/present.ts:482" --> PR
  RS --> ROW
  PR --> ROW
  ROW --> DRW

  DRW -- "s.rows, packages/hub/src/automation/derive.ts:172 (deleted in #4459)" --> PROW
  ROW -- "buildPageRows, packages/hub/src/rows/page-rows.ts:327 (forViewer, core/addressee.ts:78)" --> PROW
  GS -- "buildPageRows, packages/hub/src/rows/page-rows.ts:327" --> PROW
  GS -- "buildPageHealth, packages/hub/src/rows/page-rows.ts:379" --> PH
  PROW -- "buildPageRows call, packages/hub/src/rows-service.ts:525" --> PAY
  PH -- "buildPageHealth call, packages/hub/src/health-service.ts:129" --> PAY
  PAY -- "the rows service, packages/hub/src/rows-service.ts" --> API
```

Stage order for one issue row: `GraphPage`, `RawIssue`, `GraphIssue`, `Graph`, `IssueFacts`, `GithubSnapshot`, `Sources`, `Facts` plus `Work`, `RowState`, `Presentation`, `Row`, `DerivedRows`, `PageRow`, `PageRowsPayload`. One PR row inserts `PrNode`, `OpenPr`, `RepoWork`, `WorkGraph`, `PrSnapshot` between `GraphPage` and `GithubSnapshot`.

Facts about the stages:

| Fact | Source |
|---|---|
| The T3 side skips any intermediate graph: `RawThread` goes to `ThreadFacts` in one function, `ThreadFactsSchema` checks it. | `packages/agent/src/source/t3-source.ts:456-480`, `src/core/model.ts:745` |
| The seen marks and prefs stores are not inputs to the derivation. `rg "from '.*(seen-store|prefs-store|reviewed-store|shared-prefs)" src/core src/producer packages/hub/src/github-read packages/hub/src/rows` returns 0 lines. The reviewed sha enters as a callback. | `packages/hub/src/rows-service.ts:71`, `packages/hub/src/github-read/github-source.ts:447`, `:541` |
| `Marker` is read from an HTML comment in the issue body or comments, so the stored mark enters at `markerOf`. | `src/producer/issue-graph/comment-facts.ts:13-17` |
| A repo with no PR work yet returns `prs: []` and `envs: []` with the issue facts intact. | `packages/hub/src/github-read/github-source.ts:516-517` |
| `DerivedRows` rows are cached per subject by a hash of their inputs (`RowCache`). | `src/core/derive.ts:47-60` |

## Duplicate derivations

Rule for inclusion: the same predicate or state is computed from the same inputs at more than one place. Counts are copies inside `src/core`, `src/producer` and the hub and agent code that moved out of `src/shell` (deleted in #2368) unless the row says otherwise.

| # | Derivation | Copies | Locations |
|---|---|---|---|
| 1 | Deferred until the end of the local day of `until` | 1 | `packages/core/src/story-rows.ts:104` (`deferredEnd`, the one definition). `src/core/derive.ts:9`, `src/core/facts.ts:2`, `src/core/automation.ts:32`, `src/producer/common/story-state.ts:4`, `packages/hub/src/github-read/github-source.ts:24` and `packages/core/src/epic-rows.ts:5` import it. The local copy in `src/producer/common/epic-state.ts` (deleted in #1828), the copies in `src/core/derive.ts` and `src/core/facts.ts` (#2013) and the `src/producer/common/story-state.ts` definition (deleted in chore/docketship-audit-cleanup) are gone. |
| 2 | Waits on James (a thread ended `WAITING ON JAMES`, or a row sits in `needs-you`) | 7 | `src/core/work.ts:190,234` (parse), `src/core/work.ts:313` (second construction of `{ kind: 'james' }`), `src/core/present.ts:208` (forces `need: 'answer'`), `src/core/present.ts:494-515` (`jamesStep` reads the ending text again), `src/core/present.ts:521-523` (`mergeHoldAsked`), `src/core/addressee.ts:28-34` (re-derives who from `section === 'needs-you'`), `packages/hub/src/rows/page-rows.ts:61` (`waitingOnOf` skips the james wait). `packages/hub/src/row-github-verbs.ts:184` and `packages/hub/src/row-launch-verbs.ts:1294` call `jamesStep` again outside the pipeline. |
| 3 | The set of ops that launch a thread (`LAUNCH_OPS`) | 4 in core, 4 outside | `src/core/action-spec.ts:26-70` (`launch: true` field), `src/core/action-spec.ts:100` (`LAUNCH_OPS`, one caller: `src/core/action-request.ts:9`), `src/core/action-request.ts:9` (`BARE_LAUNCH_OPS`), `src/core/action-request.ts:45` (`ENVIRONMENT_OPS`), `src/core/model.ts:292` (`LAUNCH_KINDS`). Outside those dirs: `src/page/row-actions.tsx:179` (second `ENVIRONMENT_OPS`), `packages/hub/src/app-helpers.ts:5`, `src/launch/autostart.ts:494`, `src/page/use-picker-page.ts:187`. | (deleted in the v2 cutover)
| 4 | Marker reason text parsed back into a wait state (`WAITING ON <ref> (thread <id>)`) | 4 regexes | `src/core/automation.ts:86-92` (`parseWaitReason`), `src/core/facts.ts:69`, `src/core/facts.ts:77`, `packages/hub/src/github-read/github-source.ts:167`. The writer is `src/core/automation.ts:82-84` (`waitReason`) and `packages/hub/src/automation/perform.ts:28`. |
| 5 | Label text parsed back into state | 1 in the pipeline, 3 in the page | `packages/hub/src/rows/row-log.ts:108-118` strips the suffix `' (T3 unreadable)'` that `src/core/present.ts:575` appends. Page side: `src/page/rows-model.ts:57`, `src/page/suggestions.ts:68` (`label.includes('HIGH:')`), `src/page/row-format.ts:126` (`label.startsWith(word)`). No file in `src/core`, `src/producer`, `packages/hub/src/github-read` or `packages/hub/src/rows` writes `HIGH:`. | (deleted in the v2 cutover)
| 6 | Disposition reduced to the seven-state `OptionStatus` | 4 | `src/producer/common/story-state.ts:98-135` (`decideState`, ten steps), `src/producer/issue-graph/classify.ts:275-278` (calls `storyState`, then builds a lane), `src/core/facts.ts:102-126` (`storyDisposition`), `packages/hub/src/rows/action-target.ts:110-130` (`statusOf`). |
| 7 | Staleness applies to ready, blocked, and answer rows | 3 | `src/core/facts.ts:142-149` (`staleSince`), `src/core/derive.ts:96,262` (`STALE_DISPOSITIONS` plus the `needs-owner` and `answer` test, for the timer), `src/producer/common/story-state.ts:88-94` (`staleIfOld`). |
| 8 | Check rollup to `success`, `failure`, `pending`, `none` | 5 | `src/core/checks.ts:26` (`rollupVerdict`, its header says "decided here and nowhere else"; its callers are `src/audit/github-source.ts:38` and `src/github-writes/merge-pr.ts:84`, not the pipeline), `src/producer/pr-graph/fetch.ts:173` (`mapChecks`), `packages/hub/src/github-read/pr-state.ts:70-76`, `packages/hub/src/github-read/github-reads.ts:110-113`, `src/producer/pr-graph/fetch.ts:173-184` (failing contexts). The three shell and producer copies use different conclusion sets: `pr-state.ts:53` fails on any conclusion outside `SUCCESS`, `NEUTRAL`, `SKIPPED`; `github-reads.ts:110` marks other unlisted conclusions `pending`. |
| 9 | Approval label match (`entry` ending in `/*` is a prefix) | 2 | `src/core/facts.ts:108-110` (`hasMatchingLabel`), `src/core/present.ts:467-473` (inline, inside `jamesStep`). |
| 10 | Classifying the same issue graph | 2 per derive | `packages/hub/src/github-read/github-source.ts:243-244` (`dataFindings` from `classify`), `packages/hub/src/rows/page-row-details.ts:45-47` (for `epicCodes` and `ladderId`) (`createLadderIds` in `packages/hub/src/rows/ladder-ids.ts` was the third site; deleted in chore/docketship-audit-cleanup). `src/producer/issue-graph/ladder-id.ts:79` is a fourth call. |
| 11 | Open `blocked_by` refs | 3 | `src/core/facts.ts:23` (`openRefs`), `packages/hub/src/rows/action-target.ts:177` (`afterOf`), `packages/hub/src/rows/page-rows.ts:72` (`dependenciesOf`, dedupes without filtering state). |
| 12 | Snooze | 2 | `src/core/derive.ts:99,114` (`fingerprintOf`, `snoozeActive` over ledger `SnoozeRecord`), `tools/conductor/core/snooze.ts` (outside `src/`). The marker-comment copy in `src/producer/common/snooze.ts` (deleted in #1828) is gone. |
| 13 | Branch name to story id | 2 | `src/producer/threads/report.ts:10` (`storyFromBranch`), `src/producer/work-graph/build.ts:62` (`storyIdFromBranch`). |
| 14 | `## Done when` heading test | 3 | `src/core/done-when-items.ts:221` (`hasDoneWhenSection`, which classify, the hub and done-check share since #3696), `src/core/issue-body.ts:12` (`ISSUE_DONE_WHEN_HEADING_RE`), `packages/hub/src/github-read/github-source.ts:55` (`BOLD_DONE_WHEN`, bold variant). |
| 15 | PR fields copied one by one | 3 | `src/producer/pr-graph/fetch.ts:363-407` (`toOpenPr`), `src/producer/work-graph/build.ts:133-137` (`PrNode` from an open PR), `packages/hub/src/github-read/github-source.ts:387-421` (work graph PR node to `PrSnapshot`). `reviewedSha` is set at `github-source.ts:290` (always null in production, since `steps()` passes no callback to `prSnapshotsFromWorkGraph`) and again at `github-source.ts:475`. |

Total: 15 derivations with more than one copy.

## Unused stages

Command used for the count column: `grep -rlw --include='*.ts' --include='*.tsx' <symbol> src | grep -v <own file> | wc -l`. The count is files outside the symbol's own file. "Tests" is the same command over `tests/`.

| Symbol | Defined at | Files in src outside own file | Files in tests | Note |
|---|---|---|---|---|
| `LAUNCH_OPS` | `src/core/action-spec.ts:100` | 1 (`src/core/action-request.ts:5,9`) | 3 | Exported array; 1 occurrence in its own file (the definition). |
| `SECTIONS` | `src/core/model.ts:578` | 0 | 2 | 1 occurrence in its own file. |
| `classify` lanes (`Classified.lane`) | `src/producer/issue-graph/schema.ts:238`, set at `classify.ts:302` | 4 production callers read other fields | n/a | `github-source.ts:198` reads `reasons` and `epic`; `page-row-details.ts:34` reads `ladderId` and `epic`. No production code reads `.lane`: `rg "\.lane\b" src/producer src/core packages/hub/src/github-read packages/hub/src/rows` matches only `src/core/work.ts:407` (`quota.lane`) and `src/core/automation.ts:986` (`mergeLane`), neither a `Classified` lane. |

Count: 1 constant with no production caller (`SECTIONS`) and 1 constant with one (`LAUNCH_OPS`), plus 1 stage (classify lanes) that runs and has no reader. On 2026-11-03 the table held 12 functions or constants and 2 stages (the `ThreadNode` branch and classify lanes); #1828 and #2013 deleted `epicState` of `src/producer/common/epic-state.ts` (a different `epicState` lives in `packages/core/src/epic-state.ts` and has callers), `parseSnooze`, `snoozeStatus`, `isSnoozed`, `snoozeLine`, `issueDraftingText`, `resolveWatchedBranchFast`, `projectsWithVision`, `fetchAllRepoWork`, `reposFromRegistry` and the `ThreadNode` branch (`rg -w` for each of these names except `epicState` over `src` and `packages` returns no match). A scan of every exported symbol in `src/core`, `src/producer` and `src/shell` (deleted in #2368) found 113 with 0 importers outside their own file: 48 functions or constants and 65 types and interfaces. Of the 48, 2 are used by `launchd/update.ts`, 11 were rows of the 2026-11-03 table, and 35 are used only inside their own file (exported for tests).

Not unused despite 0 matches in `src/`: `writeUpdaterState` and `writeUpdaterTick` (`src/producer/common/updater-state.ts:64,78`) are called from `launchd/update.ts`.

## Prior review items 11, 12, 13

Source: `docs/analysis/2026-10-29-v1-architecture-review.md`.

| Item | Claim | Status at this commit |
|---|---|---|
| 12 | `github-source.ts` re-parses classify reason text with `/^after: (.+) is unresolved$/`. | Gone. `rg "is unresolved" packages/hub/src/github-read src/core src/producer` returns 0 lines. `github-source.ts:71-77` maps `reason.code` through `FINDING_CODE_OF`. |
| 12 | "Deferred until end of local day" has three copies. | Two copies now (row 1 above). `src/producer/common/epic-state.ts:41` (deleted in #1828) was the fourth. |
| 12 | The unused `WorkGraph` step passes `threads: []`. | Gone. `ThreadNode`, `addThread` and the `threads` argument were deleted in #2013 (`rg -w ThreadNode src packages` returns no match). |
| 12 | `storyState` and the classify lanes go. | Still present. `storyState` runs at `classify.ts:281`; no code reads the lane. |
| 12 | Six layers. | Still six: `Graph`, `Classified`, `IssueFacts`, `Facts`, `Work`/`RowState`/`Presentation`, `PageRow`. The page adds `rows-model.ts` (outside this review). |
| 11 | `if (syncStore === null)` branches live in `server.ts`. | Gone. `rg syncStore src packages --include='*.ts'` returns no match. The `src/server/wire-*.ts` files that held the branches were deleted in #2368. |
| 13 | Page parses label text. | Still true (row 5). `row-format.ts:126` and `isHigh` remain. |
| 13 | "Waits on James" exists six times. | Seven places inside the pipeline dirs (row 2), plus page and app copies. |
| 8 | `process.env.VITEST` in production. | `rg "process\.env\|VITEST" src/core src/producer packages/hub/src/github-read packages/hub/src/rows` returns 0 lines; `scripts/lint-io.ts` bans it. |
