# State machines: story, epic, PR, T3 thread, picker row, start queue

Branch `story/architecture-review`. Every `file:line` below comes from a command run on this worktree on 2026-11-03 and 2026-11-04. No server, test or GitHub call ran.

## Direction chosen (2026-11-05)

James agreed to this shape for the hub (layout B in `topology.md`):

- **One table per machine.** Story, epic, PR, thread and start queue each get one pure function written as a typed table: state, event, next state, and the trigger (`op`, `webhook`, `sweep`, `t3`, `tick`, `ending`). The row combines the story, PR and thread states. `storyFacts`, `work`, `present` and `storyDisposition` fold into those tables.
- **The hub decides; clients render.** The hub sends each row's finished state. The page stops re-deriving its 25 decisions and the frame its 5 (`client-api-usage.md`).
- **Typed thread endings.** A thread reports its ending as a `docketship_report` block, carried up through the agent link. The six prose parsers in `t3-boundary.md` stay only as the fallback.
- **Docs come from the tables.** The Mermaid diagrams and the transition tests are generated from the tables, so section 8's drift cannot recur.
- **Drift resolved.** James approved the rulings below on 2026-11-05. `git blame` on each line pair set "newer": a code line changed by a feature commit after the 2026-10-17 restore (#707) is newer than a doc line untouched since. A tie means both lines date to #707.

| # (section 8) | Newer | Ruling |
|---|---|---|
| 1 | tie | Doc intent: one story table |
| 2 | code (2026-10-24, policy hold) | Code: blocked decides before an open question |
| 3, 4, 5, 8, 9 | tie | Code; the doc is updated |
| 6 | code (2026-11-04, perf only) | Doc intent: a merged PR counts as epic progress |
| 7, 10, 11, 12, 13, 14, 15, 16, 17 | code | Code; the doc is updated |
| 18 | code (2026-10-28) | Code, as the fallback behind the typed report |
| 19 | doc (2026-10-30) | Doc: reviewed marks are shared, held by the hub |
| 20 | tie | Code; the 2026-10-08 analysis is marked superseded |
| 21 | tie | Doc intent: one table per machine |

Doc-intent rulings (1, 6, 19, 21) are hub build work. Code rulings are `reqts/` updates.

## How to read these machines

A story, an epic and a PR hold no state field in docketship. `deriveRows` (`src/core/derive.ts:215`) recomputes every state from GitHub, T3, the ledger and policy on each derive (`reqts/row-lifecycle.md:11`). A "transition" in the first three diagrams is therefore a change to one input (a label, a marker comment, a webhook-fed PR field, a closed issue) that makes the pure function return a different value. The trigger column names the thing that changes the input.

Trigger kinds used in the tables:

| Kind | Meaning | Entry point |
|---|---|---|
| `op` | A row action, `POST /api/rows/{id}:<op>` (one verb per op) | `packages/hub/openapi.yaml:1871-4953`, verb lists at `packages/hub/src/app.ts:148` |
| `route` | Another hub route | `packages/hub/openapi.yaml` |
| `webhook` | A GitHub event delivered by the relay, then reduced by the mirror | `relay/src/index.ts:105-118`, `packages/hub/src/github.ts:653-688`, `src/github-mirror/router.ts:50` |
| `sweep` | The 15-minute full graph read | `reqts/row-lifecycle.md:393` |
| `t3` | A T3 thread or run event, seen through the SQLite watcher or the 30 s poll | `src/t3/db-watch.ts:24` |
| `tick` | A timer or automation tick in the hub | file:line in the row |
| `ending` | The text or typed report a thread ends its turn with | `src/core/work.ts:290-325` |
| `thread-write` | A write a story thread makes through the `docketship issue-status` CLI or `gh` | `src/cli/commands/issue-status-cli.ts`, `src/producer/picker/issue-marker-write.ts:45` |

A marker is a status comment on the issue, not the issue body (`src/producer/picker/issue-marker-write.ts:45-57`, `statusWriteCalls` posts or patches a comment). Marker statuses are `needs-input`, `ready`, `blocked`, `deferred`, `active`, `done`, `dropped` (`src/core/model.ts:39`).

Storage names refer to `docs/architecture/data-inventory.md`. That file lists state store keys, sqlite tables and files. It lists no GitHub-hosted state, so GitHub labels, markers and issue state appear here as "GitHub".

## 1. Story issue

Source: `storyFacts` and `storyDisposition` (`src/core/facts.ts:101-144`), then the done-claimed override (`src/core/derive.ts:318-314`). First match wins in this order: closed (`facts.ts:20`), deferred (`:32`), external hold (`:52`), on-hold label or data finding (`:44`), blocked marker (`:59`), open `blocked_by` (`:75`), an unanswered `## Owner inputs` item on a story with no closing PR as approve (`ownerInputsGate`), `needs-decision` with an open closing PR as answer, in-review (`:99`), approve (`:105`), answer (`:107`), review (`:108`), repro (`:112`), define (`:113`), stopped (`:116`), ready (`:117`).

```mermaid
stateDiagram-v2
  [*] --> Ready
  Ready --> InReview: S1
  InReview --> Ready: S2
  InReview --> ClosedDone: S3
  InReview --> ClosedItems: S4
  Ready --> ClosedDone: S5
  Ready --> ClosedDropped: S6
  ClosedDone --> Stopped: S7
  ClosedDropped --> Stopped: S8
  ClosedItems --> ClosedDone: S9
  ClosedItems --> Stopped: S10
  Ready --> Define: S11
  Define --> Ready: S12
  Ready --> Repro: S13
  Repro --> Ready: S14
  Ready --> Review: S15
  Review --> Ready: S16
  Ready --> Answer: S17
  Answer --> Ready: S18
  Ready --> Approve: S19
  Approve --> Ready: S20
  Ready --> Stopped: S21
  Stopped --> Ready: S22
  Stopped --> DoneClaimed: S23
  Ready --> DoneClaimed: S24
  DoneClaimed --> ClosedDone: S25
  Ready --> InReview: S41
  Stopped --> InReview: S42
  Ready --> Blocked: S26
  Blocked --> Ready: S27
  Ready --> Deferred: S28
  Deferred --> Ready: S29
  Deferred --> Stopped: S30
  Ready --> HeldOnHold: S31
  HeldOnHold --> Ready: S32
  Ready --> HeldMarker: S33
  HeldMarker --> Stopped: S34
  Ready --> HeldData: S35
  HeldData --> Ready: S36
  Ready --> HeldExternal: S37
  HeldExternal --> Ready: S38
  Ready --> HeldUntrusted: S39
  HeldUntrusted --> Ready: S40
```

State names map to `Disposition` values (`src/core/model.ts:517-523`) in `storyStateName` (`packages/core/src/story-state.ts:36-57`): `ClosedDone` and `ClosedDropped` are `closed` with `how` `done` or `dropped`; `ClosedItems` is `closed` with `reviewItems` not empty (presentation key `closed-items`, `src/core/present.ts:270`). The held states `HeldOnHold`, `HeldMarker`, `HeldData`, `HeldExternal`, `HeldUntrusted` are `held` with `why.code` `on-hold-label`, `marker`, `data`, `external`, `untrusted-author`; `Approve`, `Answer`, `Review`, `Repro`, `Define`, `Stopped`, `DoneClaimed` are `needs-owner` with `need` `approve`, `answer`, `review`, `repro`, `define`, `stopped`, `done-claimed`.

docketship#4089: a story whose build thread ended `claims-done` in a repo that sets `verify`, with a gate that is `failed` or `not-run` (`src/core/verify-gate.ts`), reads `needs-owner` need `verify-failed`. `derive.ts` sets it after the table decides, and `storyStateName` reads it as `Review`, so the table has no state of its own for it.

Edges leave `Ready` because `Ready` is the fall-through. An edge `Ready -> X` stands for "any state below X in the order above whose input changed to match X". Edges that close or defer apply from every open state; the diagram draws them once.

### Story transitions

| ID | From | To | Trigger | Kind and source |
|---|---|---|---|---|
| S1 | Ready | InReview | A PR that closes the story opens | `webhook` `pull_request` `opened` (`src/github-mirror/reduce-pr.ts:177`, `src/github-mirror/adapters/picker.ts:196` reads GitHub once); `facts.ts:99` |
| S2 | InReview | Ready | The closing PR closes unmerged, or a `ready` marker with reason `wake undelivered` exists | `webhook` `pull_request` `closed` (`reduce-pr.ts:125`); `facts.ts:98-99` (`UNDELIVERED_WAKE_REASON`, `model.ts:116`) |
| S3 | InReview | ClosedDone | The PR merges and GitHub closes the issue | `op` `merge` or `merge-now` (`actions.ts:252,325`, `src/github-writes/merge-pr.ts:141`); tick auto-merge (`src/core/automation.ts:751-753`); then webhook `issues` `closed` (`src/github-mirror/reduce.ts:10`, applied by the handler at `:54-86`) |
| S4 | InReview | ClosedItems | The PR merges and unaccepted `owner:` Done-when items remain | Same as S3; `facts.ts:24` (marker closed with `reviewItems`), `present.ts:256` |
| S5 | Ready | ClosedDone | The issue closes as completed | `op` `close` with default `as` (`actions.ts:280`, `src/github-writes/issue-actions.ts:14`); the GitHub webhook `issues` `closed`; `thread-write` `done` marker with review items (`facts.ts:24`) |
| S6 | Ready | ClosedDropped | The issue closes as not planned or duplicate, or a `dropped` marker exists | `op` `close` with `as: dropped` (`issue-actions.ts:46`); `webhook` `issues` `closed`; `facts.ts:27` |
| S7 | ClosedDone | Stopped | Reopen: `gh issue reopen` then an `active` marker with a fresh `confirmedAt` | `op` `reopen` (`actions.ts:420`, `src/github-writes/story-writes.ts:37`, `:14`); the `active` marker with no thread reads `stopped` (`facts.ts:116`) |
| S8 | ClosedDropped | Stopped | Same as S7 | `op` `reopen` |
| S9 | ClosedItems | ClosedDone | The last review item is accepted, or a follow-up story replaces it | `op` `accept-item` (`actions.ts:240`), `op` `file-follow-up` (`actions.ts:246`) |
| S10 | ClosedItems | Stopped | Same as S7 | `op` `reopen` |
| S11 | Ready | Define | `## Done when` removed or a lint line appears | `webhook` `issues` `edited`; `facts.ts:113` |
| S12 | Define | Ready | The Define thread writes the section into the issue body | `op` `define` (launch kind `define`, `src/core/model.ts:290`), then webhook `issues` `edited` |
| S13 | Ready | Repro | A `defect` label exists and no `**Repro:**` comment exists | `webhook` `issues` `labeled`; `facts.ts:112` |
| S14 | Repro | Ready | A thread posts a `**Repro:**` comment | `op` `repro` (launch kind `repro`), then `webhook` `issue_comment` `created` (`reduce-edge.ts:142`) |
| S15 | Ready | Review | A `needs-review` marker or label | `thread-write` marker (`rawStatus` `needs-review`), `webhook` `issues` `labeled`; `facts.ts:108` |
| S16 | Review | Ready | The Review thread clears the marker or label | `op` `review` (launch kind `review`) |
| S17 | Ready | Answer | A `needs-input` marker, a `## Parked` bullet, an open question, or the `needs-decision` label | `thread-write` marker; story budget park (`src/budget/story-budget.ts:177`); post-merge failure (`pickPostMergeEscalations`, `src/github-writes/post-merge.ts:105`); `facts.ts:80-87,106` |
| S18 | Answer | Ready | James answers and the thread rewrites the marker, or every Parked bullet is answered | `op` `answer` or `answer-with-text` (launch kind `answer`); `tick` label sync removes `needs-decision` (`src/github-writes/label-sync.ts:1-6`) |
| S19 | Ready | Approve | The repo's `storyDefault` is `proposed`, or an approval label (`risk/*`, `compliance/*`) is present, and `approved` or `agent-in-progress` is absent | `webhook` `issues` `labeled`; policy read; `facts.ts:101-105`, `src/core/model.ts:391-403` |
| S20 | Approve | Ready | The `approved` label is added | `op` `approve` (two paths: label write at `actions.ts:145-176`, or an Approve thread through `launchOp`); `webhook` `issues` `labeled` |
| S21 | Ready | Stopped | A thread writes the `active` marker and later ends with no PR | `thread-write` marker; `facts.ts:116` |
| S22 | Stopped | Ready | The marker changes to `ready` or the issue gets a different status comment | `thread-write` marker; `op` `bind` (`actions.ts:457`) attaches a live thread and the row turns busy instead |
| S23 | Stopped | DoneClaimed | The last thread settled with the settle block or `EXIT: done` and no later launch exists | `ending` (`work.ts:345-349`, `settledClaimsDone`); `derive.ts:307-312` |
| S24 | Ready | DoneClaimed | Same as S23 with the marker not yet `active` | `ending`; `derive.ts:307-312` |
| S25 | DoneClaimed | ClosedDone | James closes the issue | `op` `close` (primary, `present.ts:248`) |
| S26 | Ready | Blocked | An open `blocked_by` edge, or a `blocked` marker with an open ref | `webhook` `issue_dependencies` `blocked_by_added` (`reduce-edge.ts:234`); `thread-write` `issue-status blocked --ref`; `facts.ts:59-78` |
| S27 | Blocked | Ready | Every blocker closes, or the edge is removed | `webhook` `issues` `closed` on the blocker, `issue_dependencies` removal; `op` `unblock` (launch kind `unblock`) |
| S28 | Ready | Deferred | A `deferred` marker with `until` on or after today | `thread-write` `issue-status deferred --until` (no row op writes it; `ACTION_OPS` at `model.ts:501` has no `defer`); `facts.ts:32-39` |
| S29 | Deferred | Ready | Local midnight after `until` passes | `tick` row timer `deferredEnd` (`derive.ts:316`, `src/producer/common/story-state.ts:84`) |
| S30 | Deferred | Stopped | Undefer writes the `active` marker | `op` `undefer` (`actions.ts:415`, `story-writes.ts:32`) |
| S31 | Ready | HeldOnHold | The `on-hold` label is added | `webhook` `issues` `labeled`; `facts.ts:45` |
| S32 | HeldOnHold | Ready | The label is removed | `op` `release` (`actions.ts:405`, `story-writes.ts:22-26`) |
| S33 | Ready | HeldMarker | A `blocked` marker with no refs | `thread-write` marker; `facts.ts:69` |
| S34 | HeldMarker | Stopped | Release writes the `active` marker | `op` `release` (`story-writes.ts:27-28`) |
| S35 | Ready | HeldData | A data finding (cycle, dropped blocker, no epic, blocker overflow, unknown journey) | `sweep` or `webhook` `sub_issues` / `issue_dependencies`; `facts.ts:46-47`, `model.ts:32` |
| S36 | HeldData | Ready | The finding clears after a fix | `op` `fix` (launch kind `fix`); `op` `release` answers 409 for this hold (`actions.ts:409`) |
| S37 | Ready | HeldExternal | A label named by a policy `holds` entry, without its `unless` label | `webhook` `issues` `labeled`; policy; `facts.ts:52-56` |
| S38 | HeldExternal | Ready | The outside reviewer's label changes | `webhook` `issues` `unlabeled`; `op` `release` answers 409 (`actions.ts:410`) |
| S39 | Ready | HeldUntrusted | An issue is filed by a login that is not the repo owner, not a `trusted_authors` login and not OWNER, MEMBER or COLLABORATOR, with no `approved` label added by a trusted actor (docketship#3289) | `sweep` (the graph read carries `authorAssociation` and the newest `approved` LabeledEvent); policy `trusted_authors`; `facts.ts` `untrustedAuthorDisposition` |
| S40 | HeldUntrusted | Ready | A trusted login adds `approved`, or the login joins `trusted_authors` | `sweep`; `op` `release` answers 409 (`row-github-verbs.ts` `release`) |
| S41 | Ready | InReview | Same as S24 while a PR that closes the story is open: a `wake undelivered` marker reads such a story as Ready, and the PR's merge closes it (docketship#4861). An open PR whose `closes` names the story, or whose head branch is `story/<N>-slug` or `story/<EPIC>-<N>-slug`, counts with the story's own closing list | `ending`; `derive.ts` `openPrsNamingStory`; the `claimed-in-review` override row (`packages/core/src/story-rows.ts`) |
| S42 | Stopped | InReview | Same as S41 from Stopped | `ending`; the `claimed-in-review` override row |

A press of `start` on `Ready` or `Stopped` (`op` `start`, launch kind `start`) leaves `Disposition` unchanged. It changes the row's `Work` (section 5). The hub presses `start` itself on eligible `Ready` rows through `pickAutostart` (`packages/hub/src/automation-launch.ts:339`) for repos with `autostart`.

### Story: unreachable states and forbidden-but-allowed transitions

| Finding | Evidence |
|---|---|
| `needs-owner` values `activate` and `verify` are in the shared `NeedsOwnerNeed` type but `storyDisposition` never returns them. Epics return them. | `model.ts:375`; `facts.ts:94-117` has no `activate` or `verify` |
| `held: external` applies to stories only. | `facts.ts:141` omits `externalHoldDisposition` for epics |
| No row op writes `deferred`. `Deferred` is reachable only through the CLI. | `ACTION_OPS` (`model.ts:501-506`) |
| Undefer and Release land on `Stopped`, not `Ready`, because `writeActiveMarker` writes `active` and `facts.ts:116` reads it as stopped. `Stopped` offers Start with a confirm. `reqts/row-lifecycle.md:256` lists the writes without naming the result. | `story-writes.ts:14-18,22-35`; `present.ts:244-247` |
| The done-claimed override has no `issue.kind` check, so it also applies to epics. | `derive.ts:307-312` |
| A `ready` marker with reason `wake undelivered` moves `InReview` back to the fall-through; `reqts/auto-fix.md` describes only what that does to the PR's Fix (docketship#4325). | `facts.ts:98-99` |
| The legacy `storyState` function still decides states in `classify.ts`, a second implementation beside `storyDisposition`. | `src/producer/issue-graph/classify.ts:275`, `src/producer/common/story-state.ts:98` |

### Story: where state is stored

| State input | Store |
|---|---|
| Issue open or closed, `stateReason`, labels, `## Done when`, `## Parked`, questions, sub-issues, `blocked_by` | GitHub, mirrored in the state store `gh:<repo>:issues` (`data-inventory.md:39`) |
| Marker (`needs-input`, `blocked`, `deferred`, `active`, `done`, `dropped`, `ready`) | GitHub status comment on the issue (`issue-marker-write.ts:45`); same mirror |
| `approved`, `agent-in-progress`, `agent-ready` | GitHub labels. Docketship removes a stale `agent-in-progress` (`src/github-writes/label-sync.ts:5`). It writes neither `agent-ready` nor the claim swap; `rg` finds no writer in `src/` |
| Policy (`storyDefault`, `approvalLabels`, `holds`, `autostart`) | `~/Sites/system/master/projects.json` and repo override files (`data-inventory.md:198`) |
| Disposition value | Derived only; row cache in memory (`derive.ts:22-52`) |
| Snooze | the state store `snooze` / `picker.db` `snooze` (`data-inventory.md:35,85`) |

## 2. Epic issue

Source: `epicDisposition` (`src/core/facts.ts:162-173`). Order: closed, deferred, on-hold label or data finding, blocked marker, `blocked_by`, `needs-input` marker, `proposed` label, every child closed, ready. The `stale` annotation uses the newest child `closedAt` and `epicStaleAfterMs` (`derive.ts:288-297`).

```mermaid
stateDiagram-v2
  [*] --> Ready
  Ready --> Proposed: E1
  Proposed --> Ready: E2
  Ready --> Verify: E3
  Verify --> Ready: E4
  Verify --> Answer: E5
  Verify --> ClosedDone: E6
  Ready --> Answer: E7
  Answer --> Ready: E8
  Ready --> Blocked: E9
  Blocked --> Ready: E10
  Blocked --> Verify: E11
  Ready --> Deferred: E12
  Deferred --> Ready: E13
  Ready --> HeldOnHold: E14
  HeldOnHold --> Ready: E15
  Ready --> HeldMarker: E16
  HeldMarker --> Ready: E17
  Ready --> HeldData: E18
  HeldData --> Ready: E19
  Ready --> ClosedDone: E20
  Ready --> ClosedDropped: E21
  ClosedDone --> Ready: E22
  ClosedDropped --> Ready: E23
  Ready --> ClosedItems: E24
  ClosedItems --> ClosedDone: E25
  Ready --> DoneClaimed: E26
  DoneClaimed --> ClosedDone: E27
```

| ID | From | To | Trigger | Kind and source |
|---|---|---|---|---|
| E1 | Ready | Proposed | The `proposed` label is added | `webhook` `issues` `labeled`; `facts.ts:145` |
| E2 | Proposed | Ready | The label is removed and an `active` marker written | `op` `activate` (`actions.ts:235`, `src/github-writes/activate.ts:16-21`) |
| E3 | Ready | Verify | At least one sub-issue and all closed | `webhook` `issues` `closed` on the last child, `sub_issues`; `facts.ts:146-148` |
| E4 | Verify | Ready | Verify finds a gap, files a story under the epic, and writes `active` | `thread-write` `docketship epic-verify` (`src/cli/commands/epic-verify-cli.ts`), per `reqts/inbox-9-epic-states.md:54` |
| E5 | Verify | Answer | Verify finds an unchecked `owner:` item and writes `needs-input` | `thread-write` `epic-verify` (`inbox-9-epic-states.md:53`) |
| E6 | Verify | ClosedDone | Every evidence line checked: the CLI closes the issue and writes `done` | `thread-write` `epic-verify`; also `op` `close` (`present.ts:243`) |
| E7 | Ready | Answer | A `needs-input` marker | `thread-write` marker; `facts.ts:144` |
| E8 | Answer | Ready | The marker is rewritten | `op` `answer` (launch kind `answer`) |
| E9 | Ready | Blocked | A `blocked` marker whose reason reads `WAITING ON #children (thread X)` with open children, or a `blocked_by` edge | `ending` `WAITING ON #children` (`work.ts:219`), `thread-write` marker; `facts.ts:62-68,74-77` |
| E10 | Blocked | Ready | Blockers close and children remain open | `webhook` `issues` `closed` |
| E11 | Blocked | Verify | The last child closes | `webhook` `issues` `closed`; `facts.ts:66-67` returns null when no child is open |
| E12 | Ready | Deferred | A `deferred` marker with a future `until` | `thread-write` `issue-status deferred --until` |
| E13 | Deferred | Ready | Local midnight after `until`, or Undefer (an epic has no `stopped`, so `active` reads `ready`) | `tick` `deferredEnd`; `op` `undefer` |
| E14 | Ready | HeldOnHold | `on-hold` label | `webhook` `issues` `labeled`; `facts.ts:45` |
| E15 | HeldOnHold | Ready | Label removed | `op` `release` |
| E16 | Ready | HeldMarker | A `blocked` marker with no refs, or epic children that changed or could not be read | `thread-write` marker; `facts.ts:63-65,68` |
| E17 | HeldMarker | Ready | Release writes the `active` marker | `op` `release` |
| E18 | Ready | HeldData | Data finding | `sweep`; `facts.ts:46-47` |
| E19 | HeldData | Ready | Finding clears | `op` `fix` |
| E20 | Ready | ClosedDone | Issue closes as completed | `op` `close` (confirm text `CLOSE_EPIC`, `present.ts:230`); `webhook` `issues` `closed` |
| E21 | Ready | ClosedDropped | Issue closes as not planned | `op` `close` with `as: dropped` |
| E22 | ClosedDone | Ready | Reopen | `op` `reopen` |
| E23 | ClosedDropped | Ready | Reopen | `op` `reopen` |
| E24 | Ready | ClosedItems | Closed with unaccepted review items | `facts.ts:24` |
| E25 | ClosedItems | ClosedDone | Last item accepted | `op` `accept-item`, `file-follow-up` |
| E26 | Ready | DoneClaimed | A settled thread claimed done and no later launch exists | `derive.ts:307-312` |
| E27 | DoneClaimed | ClosedDone | Close | `op` `close` |

The hub starts the Verify thread itself when the row reads `Verify`: `pickEpicVerifies` (`src/launch/autostart.ts:125`, called at `packages/hub/src/automation-launch-rules.ts:469,477`) presses `verify` through the hub's launch verb with `autostart: true` (`packages/hub/src/automation-launch.ts:82`) and writes an `epic-verify` automation record (`packages/hub/src/automation-launch-rules.ts:475`). Commit `33707afe` names this "the last child of any epic closing starts a Verify thread (#1366)".

### Epic: unreachable states and forbidden-but-allowed transitions

| Finding | Evidence |
|---|---|
| `InReview`, `Approve`, `Review`, `Repro`, `Define`, `Stopped` are story-only. `epicDisposition` has no rule for them. | `facts.ts:139-150` |
| `HeldExternal` is story-only. | `facts.ts:141` |
| `stale` is an annotation. `reqts/inbox-9-epic-states.md:11` lists it as a state. | `facts.ts:152-156` |
| `reqts/inbox-9-epic-states.md:60` lists an Activate button as a Won't. `activate` is a live op. | `present.ts:238`, `actions.ts:235` |

Storage: same as stories (GitHub labels, marker comment, sub-issue edges; the state store `gh:<repo>:issues`). Child closes feed the stale clock (`derive.ts:279-283`).

## 3. Pull request

Source: `prFacts` (`src/core/facts.ts:374-409`). Order: draft, red, checking, reviewed, needs-review, auto, mergeable. The snapshot holds open PRs only, so `closed` is never returned (`facts.ts:272-273`; `derive.ts:352` drops a `closed` PR row). `Gone` in the diagram stands for "merged or closed on GitHub; the row leaves the list".

```mermaid
stateDiagram-v2
  [*] --> Draft: P1
  [*] --> Checking: P2
  Draft --> Checking: P3
  Checking --> Draft: P4
  Checking --> Red: P5
  Red --> Checking: P6
  Checking --> NeedsReview: P7
  Checking --> Auto: P8
  Checking --> Mergeable: P9
  NeedsReview --> Mergeable: P10
  Mergeable --> Checking: P11
  Mergeable --> Gone: P12
  Auto --> Gone: P13
  Auto --> NeedsReview: P14
  Draft --> Gone: P15
  Red --> Gone: P16
  Mergeable --> Red: P17
  Auto --> Red: P18
  NeedsReview --> Red: P19
  NeedsReview --> Checking: P20
  Checking --> Gone: P21
  NeedsReview --> Gone: P22
```

State to `PrFacts` kind: `Draft` `draft`, `Red` `red`, `Checking` `checking`, `NeedsReview` `needs-review`, `Auto` `auto`, `Mergeable` `mergeable` (`model.ts:395-404`).

| ID | From | To | Trigger | Kind and source |
|---|---|---|---|---|
| P1 | start | Draft | A draft PR opens | `webhook` `pull_request` `opened` (the mirror reads once, `picker.ts:188`); `facts.ts:278` |
| P2 | start | Checking | A ready PR opens; checks are pending or mergeability is `UNKNOWN` | `webhook` `pull_request` `opened`; `facts.ts:287` |
| P3 | Draft | Checking | The PR leaves draft | `webhook` `pull_request` `ready_for_review` (`reduce-pr.ts:44,145`) |
| P4 | Checking | Draft | The PR returns to draft | `webhook` `pull_request` `converted_to_draft`: absent from `UPDATE_ACTIONS` (`reduce-pr.ts:44`), so the mirror returns null and the hub reads the repo once (`reduce-pr.ts:141`, `packages/hub/src/github.ts:791-797`) |
| P5 | Checking | Red | A required check fails, or `mergeable` is `CONFLICTING`, or review decision is `CHANGES_REQUESTED` | `webhook` `check_run` / `check_suite` (`router.ts:32`); `changes-requested` arrives by `sweep` only (no `pull_request_review` handler, `rg` over `src/github-mirror` and `relay/src` finds none); `facts.ts:280-285` |
| P6 | Red | Checking | A push gives a new head sha | `webhook` `pull_request` `synchronize` (`reduce-pr.ts:130`). The push comes from a Fix thread: tick fix rule (`packages/hub/src/automation-launch-rules.ts:265-223`, one thread per red head sha) or `op` `fix` |
| P7 | Checking | NeedsReview | Checks pass and at least one hold applies (`needs-review` label, hold path or regex, `risk` not `low`, `develop -> main`, no CI, truncated file list, merge refusal) | `webhook` `check_run`; `facts.ts:208-235,288-290` |
| P8 | Checking | Auto | Checks pass, no hold, policy `autoMerge` true | `webhook` `check_run`; `facts.ts:292-296` |
| P9 | Checking | Mergeable | Checks pass, no hold, `autoMerge` false; or the reviewed sha equals the head sha | `webhook` `check_run`; `facts.ts:288,291` |
| P10 | NeedsReview | Mergeable | James marks the head reviewed, or the hold clears | `op` `mark-reviewed` (`actions.ts:275`; reviewed comment plus `reviewed.json`); `webhook` `pull_request` `unlabeled` |
| P11 | Mergeable | Checking | New push | `webhook` `pull_request` `synchronize` |
| P12 | Mergeable | Gone | PR merges | `op` `merge` (`actions.ts:252`, `src/github-writes/merge-pr.ts:141`) |
| P13 | Auto | Gone | `now >= mergesAt` and checks green, one PR per repo per tick; or an immediate merge | `tick` auto-merge lane (`src/core/automation.ts:557-598`, performed at `packages/hub/src/automation/perform.ts:504` (deleted in #4459)); op `merge-now` (`actions.ts:325`) |
| P14 | Auto | NeedsReview | A terminal merge refusal is recorded against the head sha | `tick` (`derive.ts:347` reads the `auto-merge` record value; `facts.ts:289-291`) |
| P15 | Draft | Gone | PR closes | `webhook` `pull_request` `closed` (`reduce-pr.ts:125`) |
| P16 | Red | Gone | PR closes | `webhook` `pull_request` `closed` |
| P17 | Mergeable | Red | Base moves and the PR conflicts, or a check fails | `webhook` `check_run`, `sweep`; `facts.ts:280-284` |
| P18 | Auto | Red | Same as P17 | same |
| P19 | NeedsReview | Red | Same as P17 | same |
| P20 | NeedsReview | Checking | New push; the reviewed sha no longer matches | `webhook` `pull_request` `synchronize`; `facts.ts:288` |
| P21 | Checking | Gone | PR closes | `webhook` `pull_request` `closed` |
| P22 | NeedsReview | Gone | PR closes or merges | `webhook`; `op` `merge` (refused while the `needs-review` label exists, `merge-pr.ts:120`) |

`red.why` is a list drawn from `checks`, `stale-status`, `conflict`, `changes-requested`, `queue-ejected`, `batch-failed` (`model.ts:400`). `queue-ejected` is true when a `heal:queue-ejected` record names the head sha: GitHub's merge queue dropped the PR (`packages/hub/src/queue-ejected.ts`, `reqts/queue-dropped-fix.md`). `batch-failed` is true when a `heal:batch-failed` record names the head sha: a bisect of a failed merge batch blamed the PR (`packages/hub/src/merge-batch.ts`, `reqts/merge-batch.md`). `stale-status` fires when a commit status stays pending over one hour with no check run (`facts.ts:257-264`); no `status` webhook is handled, so the sweep or the next read sees it.

An env row has two states: absent, and `env-red` (`EnvFacts`, `model.ts:406-410`). It appears when a branch head is red (`envFacts`, `facts.ts:305-307`) and disappears when the head turns green. Its only op is `fix` (`present.ts:266`).

### PR: unreachable states and forbidden-but-allowed transitions

| Finding | Evidence |
|---|---|
| `PrFacts` `closed` (`merged` or `closed`) is defined and never returned. | `model.ts:396`; `facts.ts:272-273`; `derive.ts:352` |
| The state `Auto` persists after `mergesAt`. The row stays `auto` and the auto-merge rule fires on it. `reqts/inbox-6-pr-states.md:22` says `auto` turns `merge`. | `facts.ts:295`; `automation.ts:536-537` |
| `Mergeable` follows `NeedsReview` through a reviewed sha. A push after Mark reviewed returns to review only after a new check pass (P20). | `facts.ts:288` |
| `Merge` of a `NeedsReview` PR is refused in two places: a `needs-review` label (`merge-pr.ts:120`) and a missing reviewed record (`merge-pr.ts:127-130`). The row still offers `merge` after a thread asks about a hold (`present.ts:455`). | `merge-pr.ts`, `present.ts` |

Storage: GitHub PR fields mirrored in the state store `gh:<repo>:prs` (`data-inventory.md:40`). The reviewed sha lives in a GitHub comment and in `<stateDir>/reviewed.json` (`data-inventory.md:106`, machine). Auto-merge, fix, wake and done-check records live in the `automation` record set (`data-inventory.md:36`) and `picker.db` `automation` (`data-inventory.md:83`). The facts value is derived only.

## 4. T3 thread

A T3 thread is T3's own object. Docketship reads it from `statev2.sqlite` (`src/t3/db.ts`, read by the agent in `packages/agent/src/t3-live.ts:3-6`) or, on a joined machine, its own agent reads it; the agent reports threads to the hub, which keeps them in its own thread store (`packages/hub/src/thread-store.ts:27`); the hub's rows decode them as `ThreadFacts` (`src/core/model.ts:991`). The ten run statuses come from `RUN_STATUSES` (`model.ts:172`). T3 owns the transitions among run statuses; the T3 source is outside this repo, and `reqts/row-lifecycle.md:35-42` states them from T3 `v0.0.46-nightly.20261008.2833`.

```mermaid
stateDiagram-v2
  [*] --> Unlisted: T1
  Unlisted --> Preparing: T2
  Unlisted --> LaunchFailed: T3
  LaunchFailed --> Unlisted: T4
  Preparing --> Queued: T5
  Queued --> Starting: T6
  Preparing --> Starting: T7
  Starting --> Running: T8
  Running --> Waiting: T9
  Waiting --> Completed: T10
  Running --> Completed: T11
  Running --> Interrupted: T12
  Running --> Failed: T13
  Running --> Cancelled: T14
  Running --> RolledBack: T15
  Completed --> Queued: T16
  Interrupted --> Queued: T17
  Failed --> Queued: T18
  Completed --> Settled: T19
  Interrupted --> Settled: T20
  Failed --> Settled: T21
  Cancelled --> Settled: T22
  Settled --> Archived: T23
  Settled --> Deleted: T24
```

| ID | From | To | Trigger | Kind and source |
|---|---|---|---|---|
| T1 | start | Unlisted | Docketship writes a launch record and sends `launchThread` | `op` of any launch kind (`ACTION_SPEC.launch`, `src/core/action-spec.ts`); RPC R1 (`src/t3/rpc.ts:400`, `docs/architecture/t3-boundary.md`); `work.ts:486-492` |
| T2 | Unlisted | Preparing | T3 lists the thread | `t3` shell read (`db-watch.ts:24`, 30 s poll); `work.ts:486` stops matching once `allThreads` holds the id |
| T3 | Unlisted | LaunchFailed | `listedMs` (60 s) after the send, `unsentMs` (5 min) after an attempt that never sent, or a recorded `errorCode` | `tick` row timer (`derive.ts:238`, `model.ts:347-349`); `work.ts:491,507-516` |
| T4 | LaunchFailed | Unlisted | A new attempt | `op` `retry` (`present.ts:61`); `tick` `retry` and `config-retry` rules (`packages/hub/src/automation-launch-rules.ts:251,209`) |
| T5 | Preparing | Queued | T3 queues the run | `t3` run row |
| T6 | Queued | Starting | T3 starts the run | `t3` run row |
| T7 | Preparing | Starting | T3 skips the queue | `t3` run row |
| T8 | Starting | Running | The provider session starts | `t3` run row |
| T9 | Running | Waiting | The agent turn ends and T3 drains post-terminal work | `t3` (`reqts/row-lifecycle.md:42`) |
| T10 | Waiting | Completed | Drain ends | `t3` |
| T11 | Running | Completed | The run ends without an error | `t3` |
| T12 | Running | Interrupted | A stop | `op` `stop` (`actions.ts:362`, `packages/hub/src/automation/perform.ts:295` (deleted in #4459), RPC R5 `rpc.ts:433` with `holdQueue: true`); T3 UI |
| T13 | Running | Failed | A provider or tool error, including quota | `t3`; `quotaOf` classifies it (`work.ts:296`) |
| T14 | Running | Cancelled | A cancel in T3 | `t3` |
| T15 | Running | RolledBack | A rollback in T3 | `t3` |
| T16 | Completed | Queued | A new message creates a run | `op` `reply` (`actions.ts:331`, RPC R4), `op` `resume` (`actions.ts:343`); `tick` rules `goal`, `nudge`, `wake` (`perform.ts:463,470,486`) |
| T17 | Interrupted | Queued | A new message | `op` `reply` |
| T18 | Failed | Queued | A new message | `op` `reply` |
| T19 | Completed | Settled | `thread.settle` | `op` `settle` (`actions.ts:285`), `op` `dismiss` on a done-unseen row (`actions.ts:388`), `op` `retire` (`actions.ts:304`); `tick` rules `settle-on-done`, `settle-superseded`, `settle-blocked`, `settle-untyped`, `settle-stalled`, `settle-guard`, `settle-hand`, `settle-undelivered`, `settle-cancelled` (`perform.ts:319-408`); RPC R3 (`rpc.ts:417`) |
| T20 | Interrupted | Settled | Same as T19 | same |
| T21 | Failed | Settled | Same as T19 | same |
| T22 | Cancelled | Settled | Same as T19 | same |
| T23 | Settled | Archived | A person archives the thread in T3 (docketship reads `archivedAt` on any thread, `automation.ts:268`; the diagram draws one edge) | `t3` (`archivedAt`); no docketship writer found by `rg` |
| T24 | Settled | Deleted | A delete (docketship reads `deletedAt` on any thread, `automation.ts:268`; the diagram draws one edge) | RPC R2 (`rpc.ts:409`) has no production caller; T3 UI (`t3-boundary.md`, callers table) |

`currentThread` is the newest thread with no `settledAt`, `archivedAt` or `deletedAt` (`packages/core/src/thread-copies.ts:90-91`). T3 rejects `thread.settle` while a run is `preparing`, `queued`, `starting`, `running` or `waiting` (`reqts/row-lifecycle.md:41`).

### T3 thread: how run status becomes row work

| Run state | `Work` kind | Source |
|---|---|---|
| open `user_input` request | `asking` | `work.ts:423` |
| no run, or `preparing`, `queued`, `starting`, or `running` with no assistant message | `starting` listed, then `stalled: no-first-reply` after `firstReplyMs` | `work.ts:427-441` |
| `running` | `working`, then `stalled: quiet` after `stallLimitMs` | `work.ts:446-452` |
| `completed` or `waiting` with an open subagent | `delegating` | `work.ts:454-457` |
| `completed` or `waiting` | `ended` with an ending from `classifyEnding` | `work.ts:462-476` |
| `failed`, `interrupted`, `cancelled`, `rolled_back` | `ended: errored` | `work.ts:295-301` |
| `lastGoodAt` set (remote environment read failed) | `unknown` | `work.ts:459` |

### T3 thread: unreachable states and forbidden-but-allowed transitions

| Finding | Evidence |
|---|---|
| `Archived` and `Deleted` have no docketship transition; only T3 reaches them. | `rg` finds no `archive` command in `src/t3/rpc.ts`; `thread.delete` has no caller outside tests |
| `launchPhase` returns a third kind `ended` that `Work` has no counterpart for; `launcher.ts` and `bind-thread.ts` read the same record through it. | `src/launch/phase.ts:30-52`; callers `launcher.ts:165,211`, `bind-thread.ts:53` |
| `rolled_back` counts as settled in `isSettledRun` but as running in `producer/common/t3db.ts`. | `model.ts:191-198` |

Storage: T3's `statev2.sqlite` (read-only, `t3-boundary.md` S1); the hub's thread store, keyed under `hub:` (`packages/hub/src/prefixed-store.ts:5`; the `thread-state` sets of `src/sync/` (deleted in #2368) are gone from `data-inventory.md`); `picker.db` `thread_subject` (`data-inventory.md:81`), `launch` (`:82`), `sent_model`; the state store `thread-records` (`:38`).

## 5. Picker row

A row is `{ state: RowState, presentation }` (`model.ts:553`). `RowState` is `busy { work, facts }` or `idle { facts, t3 }` (`model.ts:494-496`). `stateOf` (`derive.ts:127-133`) picks `idle` for `Work` `none` or `unknown`, and `busy` otherwise. A `failed` launch on a closed issue reads `idle` (`derive.ts:131`). Work outranks facts. The diagram draws `Work` plus the done-unseen presentation; the facts machines above fill the `Idle` state.

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> StartingUnlisted: R1
  StartingUnlisted --> StartingListed: R2
  StartingUnlisted --> Failed: R3
  StartingListed --> Working: R4
  StartingListed --> Stalled: R5
  Working --> Stalled: R6
  Working --> Asking: R7
  Asking --> Working: R8
  Working --> Delegating: R9
  Delegating --> EndedClaimsDone: R10
  Working --> EndedClaimsDone: R11
  Working --> EndedQuestion: R12
  Working --> EndedWaitingOn: R13
  Working --> EndedSilent: R14
  EndedSilent --> EndedMissing: R15
  EndedSilent --> Working: R16
  EndedWaitingOn --> Working: R17
  Working --> EndedErrored: R18
  Working --> EndedQuota: R19
  Working --> EndedWorktreeMissing: R20
  Working --> EndedQuestionCancelled: R21
  EndedQuestionCancelled --> Working: R22
  EndedWorktreeMissing --> Idle: R23
  EndedWorktreeMissing --> Working: R24
  EndedErrored --> StartingUnlisted: R25
  EndedQuota --> StartingUnlisted: R26
  EndedMissing --> StartingUnlisted: R27
  EndedClaimsDone --> Idle: R28
  EndedQuestion --> Idle: R29
  EndedWaitingOn --> Idle: R30
  EndedErrored --> Idle: R31
  EndedClaimsDone --> DoneUnseen: R32
  DoneUnseen --> Idle: R33
  Failed --> Idle: R34
  Failed --> StartingUnlisted: R35
  Failed --> ConfigBlocked: R36
  ConfigBlocked --> StartingUnlisted: R37
  Idle --> Unknown: R38
  Unknown --> Idle: R39
  Idle --> Working: R40
```

State names map to `WorkKey` (`present.ts:31-37`): `StartingUnlisted` `starting-unlisted`, `StartingListed` `starting-listed`, `Ended*` the `ended-*` keys, `ConfigBlocked` `config-blocked`, `Failed` `failed`. `Unknown` is `idle` with `t3: 'unknown'`. `DoneUnseen` is `busy` on a closed story with `unseen` set (`present.ts:204-219`). `Delegating` and `Working` can reach every `Ended*` state; the diagram draws the edges once from `Working`.

### Picker row transitions

| ID | From | To | Trigger | Kind and source |
|---|---|---|---|---|
| R1 | Idle | StartingUnlisted | A launch is recorded and its thread is absent from T3 | `op` `start`, `start-new`, `retry`, `answer`, `answer-with-text`, `review`, `define`, `repro`, `verify`, `unblock`, `fix`, `thread-on-this`, `discuss`, `approve` (launch ops, `action-spec.ts`); tick autostart (`packages/hub/src/automation-launch.ts:293`); `work.ts:486-492` |
| R2 | StartingUnlisted | StartingListed | T3 lists the thread | `t3`; `work.ts:427-441` |
| R3 | StartingUnlisted | Failed | Past the listed deadline, or the launch recorded an error code | `tick` row timer (`derive.ts:238`); `work.ts:491,507` |
| R4 | StartingListed | Working | A `running` run with an assistant message | `t3`; `work.ts:446` |
| R5 | StartingListed | Stalled | No first reply in `firstReplyMs` (10 min) | `tick` timer (`derive.ts:239`); `work.ts:427-435` |
| R6 | Working | Stalled | Quiet for `stallLimitMs` | `tick` timer (`derive.ts:241`); `work.ts:447` |
| R7 | Working | Asking | A `user_input` request opens | `t3`; `work.ts:423` |
| R8 | Asking | Working | James answers | `op` `reply` (`actions.ts:331`) |
| R9 | Working | Delegating | The run completes with an open subagent | `t3`; `work.ts:454` |
| R10 | Delegating | EndedClaimsDone | Subagents finish and the thread ends with the settle block | `ending` |
| R11 | Working | EndedClaimsDone | Report `settled`, text `YOU CAN SETTLE THIS ISSUE NOW`, or `EXIT: done` | `ending` (`work.ts:306,319`) |
| R12 | Working | EndedQuestion | Text ends in `?`, an open `user_input`, or a `## Parked` bullet | `ending` (`work.ts:320-323`) |
| R13 | Working | EndedWaitingOn | A typed `WAITING ON` line or a `docketship_report` with `state: waiting` | `ending` (`work.ts:188-192,217-241,307-314`) |
| R14 | Working | EndedSilent | No ending found | `ending` (`work.ts:324`) |
| R15 | EndedSilent | EndedMissing | Two nudges sent (`nudgeCap`), or a dropped nudge | `tick` rule `nudge` (`automation.ts:465,473`); `work.ts:462` |
| R16 | EndedSilent | Working | The hub sends a nudge and a run starts | `tick` rule `nudge` (`packages/hub/src/automation/perform.ts:461-475` (deleted in #4459)) |
| R17 | EndedWaitingOn | Working | The hub wakes the thread on a PR change, or James replies | `op` `reply`; `tick` rule `wake` (`automation.ts:388`, `packages/hub/src/automation/perform.ts:477-486` (deleted in #4459)) |
| R18 | Working | EndedErrored | Run `failed`, `interrupted`, `cancelled` or `rolled_back` | `t3`; `work.ts:295-301` |
| R19 | Working | EndedQuota | The run failed on a quota error | `t3`; `quotaOf` (`work.ts:296`); `present.ts:58` |
| R20 | Working | EndedWorktreeMissing | The thread's worktree directory is gone | `t3` (`missingWorktree`); `work.ts:294,300` |
| R21 | Working | EndedQuestionCancelled | T3 cancels the newest `user_input` and nothing ran since | `t3`; `work.ts:293` |
| R22 | EndedQuestionCancelled | Working | James presses Resume | `op` `resume` (`actions.ts:343`) |
| R23 | EndedWorktreeMissing | Idle | Retire settles the thread | `op` `retire` (`actions.ts:304`) |
| R24 | EndedWorktreeMissing | Working | Restore re-adds the worktree | `op` `restore` (`packages/hub/src/row-worktree-verbs.ts:28,48`); `tick` one restore per thread (`packages/hub/src/automation-launch-rules.ts:259`, `:561`) |
| R25 | EndedErrored | StartingUnlisted | Start new | `op` `start-new` (`present.ts:55`); `tick` one `retry` per stuck run (`packages/hub/src/automation-launch-rules.ts:599`) |
| R26 | EndedQuota | StartingUnlisted | The hub relaunches on a lane with room | `tick` `quota-relaunch` (`packages/hub/src/automation-launch-rules.ts:241`); op `start-new` |
| R27 | EndedMissing | StartingUnlisted | The hub's one Start new, then James's | `tick` `retry` (`packages/hub/src/automation-launch-rules.ts:599`); op `start-new` |
| R28 | EndedClaimsDone | Idle | The thread settles | `tick` `settle-on-done` (`automation.ts:331-334`); `op` `settle` |
| R29 | EndedQuestion | Idle | The thread settles | `op` `settle`; `tick` `settle-untyped` (`automation.ts:463`) |
| R30 | EndedWaitingOn | Idle | The thread settles because the story names the dependency | `tick` `settle-blocked` (`automation.ts:396,403,409,415`) |
| R31 | EndedErrored | Idle | James settles the dead thread | `op` `settle` |
| R32 | EndedClaimsDone | DoneUnseen | The issue is closed and James has not opened the thread since its last reply | `webhook` `issues` `closed`; `t3` `lastVisitedAt`; `present.ts:204` |
| R33 | DoneUnseen | Idle | Dismiss settles the thread | `op` `dismiss` (`actions.ts:388-397`), `tick` `settle-on-done` (`automation.ts:331-334`) |
| R34 | Failed | Idle | Dismiss marks the launch record | `op` `dismiss` (`actions.ts:398-403`) |
| R35 | Failed | StartingUnlisted | Retry | `op` `retry` |
| R36 | Failed | ConfigBlocked | The error text names a disabled provider instance | `work.ts:510-512`; `src/core/config-block.ts` |
| R37 | ConfigBlocked | StartingUnlisted | The first launch T3 accepts triggers one sweep | `tick` `config-retry` (`packages/hub/src/automation-launch-rules.ts:253`, `:465`) |
| R38 | Idle | Unknown | A T3 or GitHub source problem | `t3`, `sweep`; `work.ts:481`, `derive.ts:127-129` |
| R39 | Unknown | Idle | The source recovers | `t3`, `sweep` |
| R40 | Idle | Working | A thread docketship did not launch is bound to the row | `op` `bind` (`packages/hub/openapi.yaml:3003`); route `POST /api/rows/bindings` (`packages/hub/openapi.yaml:13174`) |

### Row presentation: section per state

A row's section comes from `WORK_TABLE` (`present.ts:42-64`) when busy and `FACTS_TABLE` (`present.ts:234-267`) when idle, then the overlays in `present` (`present.ts:470-557`). `SECTIONS` has 11 values (`model.ts:499`).

| Section | Busy work or facts that land there |
|---|---|
| `needs-you` | `asking`, `ended-claims-done` (review), `ended-question`, `ended-question-cancelled`, `ended-missing`, `ended-errored`, `ended-worktree-missing`, `stalled`, `failed`, DoneUnseen; facts `approve`, `answer`, `review`, `verify`, `stopped`, `done-claimed`, `closed-items`, `pr-red`, `pr-needs-review`, `pr-mergeable`, `env-red`; a `WAITING ON JAMES` ending |
| `running` | `starting-*`, `working`, `delegating`, `ended-silent`; a queued press (`start-queue.ts:161`); a retry in progress (`present.ts:514-523`) |
| `ready` | facts `story-ready`, `repro` |
| `draft` | facts `define` |
| `waiting` | `ended-waiting-on`, `ended-quota`, `config-blocked`; facts `in-review`, `blocked`, `deferred`, `held-external`, `pr-draft`, `pr-checking`, `pr-auto`, `pr-blocked` |
| `held` | facts `held-label`, `held-marker` |
| `needs-you` (held by a marker, unread gate reviewer reply) | facts `held-reply` |
| `tidy` | facts `held-data`; a row with `goalMissed` (`present.ts:493-501`) |
| `proposed` | facts `activate` |
| `epics` | facts `epic-ready` |
| `snoozed` | any row in `ready`, `waiting`, `held`, `draft`, `epics` with an active snooze (`present.ts:410,534`) |
| `done` | facts `closed`, `pr-closed` |

Overlays that change a row without changing its `Work` or facts (`PresentAnnotations`, `model.ts:532-554`):

| Overlay | Trigger | Source |
|---|---|---|
| `snoozed` | `op` `snooze` writes the ledger with the facts fingerprint; `op` `unsnooze`; fingerprint change or `until` passes | `actions.ts:184,225`; `derive.ts:114-120`, `derive.ts:88` (`fingerprintOf`) |
| `goalMissed` | A `start` launch shows no `GOAL:` line 30 min after listing | `derive.ts:243-250`; `present.ts:493` |
| `retry` `retrying` / `exhausted` | The hub's one retry is running or spent | `derive.ts:321`; `present.ts:514-536` |
| `hidden` (`inReviewHidden`) | A story row in `waiting` whose PR has its own row and the story has no epic | `derive.ts:389-396` |
| `stale`, `new` | Clock, marker `confirmedAt`, `createdAt` | `facts.ts:121-131` |
| `parked`, `afterMissing` | Marker reason after a GOAL line; a MERGE wait with no `blocked_by` link | `derive.ts:77-86`, `derive.ts:71` |

### Row: unreachable states and forbidden-but-allowed transitions

| Finding | Evidence |
|---|---|
| No row op reaches `Unknown`; only a source problem does. | `work.ts:481` |
| `Section` `snoozed` is a presentation overlay, never a `FactsKey` or `WorkKey` target. | `present.ts:537` |
| `WaitingOn` kinds `merge` and `children` carry no `WorkKey`; they share `ended-waiting-on` and differ by label and action. | `present.ts:94-104` |
| A `WAITING ON JAMES` text containing `approve`, `merge` or `done` is parsed into an Approve, Merge or Resume button. `reqts/thread-endings.md:70` lists decision detection as a Won't. | `present.ts:434-457` |
| Every one of the 41 `ACTION_OPS` appears in a presentation table or the queue overlay. `rg` over `present.ts` and `start-queue.ts` finds no op with zero matches. | `model.ts:501-506` |

Storage: derived only. Row cache is in memory (`derive.ts:22-52`). `picker.db` `row_log` and `row_log_state` recorded the transitions a bridge saw (`data-inventory.md:87-88`); the hub keeps the row log in the shared state store under `rowlog:<layer>:<subject>` (`packages/hub/src/rows/shared-row-log.ts:2`). Launch records live in the state store `launch` set and `picker.db` `launch` (`data-inventory.md:34,82`). Snoozes live in the state store `snooze` and `picker.db` `snooze` (`:35,85`). `seen` marks live in the state store `seen` (`:33`).

## 6. Start queue

A press over the thread cap waits in the start queue. `withStartCap` (`packages/hub/src/row-launch-verbs.ts:750`) counts running threads (`runningThreadCount`, `src/launch/start-queue.ts:10`) against the cap and calls `queue`, which writes the press through `queuePress` (`row-launch-verbs.ts:778-785`, `packages/hub/src/row-writes.ts:235`).

```mermaid
stateDiagram-v2
  [*] --> Queued: Q1
  Queued --> Launching: Q2
  Launching --> Launched: Q3
  Launching --> Queued: Q4
  Queued --> Cancelled: Q5
  Queued --> Queued: Q6
  Queued --> Launching: Q7
```

| ID | From | To | Trigger | Kind and source |
|---|---|---|---|---|
| Q1 | start | Queued | A launch op while running threads meet the cap | `op` `start` and every launch op (`packages/hub/src/row-launch-verbs.ts:670-668`); `queuePress` (`packages/hub/src/row-writes.ts:235`) |
| Q2 | Queued | Launching | A launch pass finds the running count under the cap | `tick` `drain` (`packages/hub/src/automation-launch.ts:342-371`, cap guard at `:294`; the pass drains first, then autostarts, `:358-370`) |
| Q3 | Launching | Launched | The launch records and the press leaves the queue | `packages/hub/src/automation-launch.ts:333,345` (`options.startNow` at `:384`), `packages/hub/src/row-writes.ts:240-253` (`withPressClaim` deletes the press after the launch) |
| Q4 | Launching | Queued | `start-now` failed; the press stays in the queue, because `withPressClaim` deletes it only after the launch returns | `packages/hub/src/row-writes.ts:240-253`, `packages/hub/src/row-launch-verbs.ts:833-836` |
| Q5 | Queued | Cancelled | Cancel | `op` `cancel` (`packages/hub/src/row-writes.ts:211`, `start-queue.ts:105`) |
| Q6 | Queued | Queued | Move to top | `op` `move-to-top` (`packages/hub/src/row-writes.ts:225`) |
| Q7 | Queued | Launching | Start now skips the cap | `op` `start-now` (`packages/hub/src/row-launch-verbs.ts:837-836`) |

`Cancelled` and `Launched` are terminal for the queue record. A queued press with a different launch shape answers 409 (`packages/hub/src/row-launch-verbs.ts:641-640`). The bridge's shared queue class, which let a second bridge adopt a dead bridge's presses, was deleted with its tests, so the queue has no `Adopted` state. The queue renders as a `running` row labelled `Queued (N running)` with Cancel, Move to top and Start now (`decorateQueuedRows`, `start-queue.ts:47`).

Unreachable: none found. `Q6` leaves the state unchanged and changes only order.

Storage: the state store `start-queue`, `start-queue:changes`, `start-queue:claim:<key>` (`data-inventory.md:37,50,65`).

## 7. Counts

| Entity | States | Transitions |
|---|---|---|
| Story issue | 18 | 38 |
| Epic issue | 13 | 27 |
| PR | 6 plus Gone | 22 |
| T3 thread | 15 | 24 |
| Picker row | 20 | 40 |
| Start queue | 4 | 7 |

## 8. Drift from reqts

Each row cites the doc line and the code line that disagree. "Doc" is under `reqts/` unless the path says otherwise.

| # | Doc line | Doc says | Code line | Code does | Resolved |
|---|---|---|---|---|---|
| 1 | `story-states.md:17` | `storyState` in `story-state.ts` is the one function; "none re-derives the mapping" | `src/core/facts.ts:101-124`; `src/core/derive.ts:310` | `storyDisposition` re-derives the story state; `deriveRows` calls `storyFacts`. `storyState` runs only in `classify.ts:281` |  |
| 2 | `story-states.md:25-26` | A `needs-input` marker (rule 3) decides before a `blocked` marker (rule 4) and open blockers (rule 5) | `facts.ts:96,106` | The blocked marker and open `blocked_by` return before the answer check. A story with both reads `blocked` | `story-states.md:27-28,31,38` |
| 3 | `story-states.md:13,49` | `stale` is a row status with its own section | `facts.ts:121-127`; `derive.ts:85` | `stale` is an annotation (`Annotations.stale`) that applies to `ready`, `blocked`, `answer` and changes no state | `story-states.md:13,53`; `inbox-9-epic-states.md:11` |
| 4 | `story-states.md:11-32` | Seven states; no held, in-review, repro, done-claimed, closed-items | `model.ts:377-385`; `facts.ts:44-56,98,111`; `derive.ts:307-312` | Seven `Disposition` kinds, four `held` reasons and nine `needs-owner` needs | `story-states.md:13,22-36` |
| 5 | `inbox-9-epic-states.md:11,21` | Epic states include `active` and `stale` | `facts.ts:139-150,151-155` | `ready` replaces `active`; `stale` is an annotation; `held` is a state doc lacks | `inbox-9-epic-states.md:11,15-23` |
| 6 | `inbox-9-epic-states.md:24` | Last progress takes the latest of child `closedAt`, merged PR `mergedAt`, marker `confirmedAt`, epic `createdAt` | `derive.ts:290-297` | The clock is the newest child `closedAt`, else `createdAt`. No `mergedAt` and no marker `confirmedAt` |  |
| 7 | `inbox-9-epic-states.md:42` | `POST /api/options/:id/verify` | `docs/architecture/openapi/bridge.yaml:727` (deleted in #2368); `actions.ts:464` | Verify is `POST /api/rows/{id}:verify` (`packages/hub/openapi.yaml:3636`); `rg "api/options" src packages` finds no match | `inbox-9-epic-states.md:42` |
| 8 | `inbox-9-epic-states.md:60` | An Activate button is a Won't | `present.ts:238`; `packages/hub/src/row-github-verbs.ts:37` | `activate` is an op with a handler, the primary action of the `proposed` section | `inbox-9-epic-states.md:37` |
| 9 | `inbox-6-pr-states.md:22` | `nextAutoAt` turns `auto` into `merge` after 6 h | `facts.ts:295`; `automation.ts:536-537` | The row stays `auto` after `mergesAt`; the auto-merge rule fires on `auto` rows | `inbox-6-pr-states.md:14,24` |
| 10 | `inbox-6-pr-states.md:7-11` | Red is checks, conflict or changes requested | `facts.ts:281-285`; `model.ts:399` | Red adds `stale-status`; a reviewed sha equal to the head returns `mergeable` before any hold (`facts.ts:288`) | `inbox-6-pr-states.md:5-16` |
| 11 | `row-lifecycle.md:222,228` | `red.why` lacks `stale-status`; `EnvFacts.kind` is `red` | `model.ts:399,404-405` | `stale-status` exists; `EnvFacts.kind` is `env-red` | `row-lifecycle.md:231,237` |
| 12 | `row-lifecycle.md:64` | `needs-owner` need union: approve, activate, answer, review, define, verify, stopped | `model.ts:375` | The union adds `repro` and `done-claimed` (the doc table at `row-lifecycle.md:186` lists done-claimed) | `row-lifecycle.md:64,79` |
| 13 | `row-lifecycle.md:103-110` | `Wait` and `Ending` unions | `model.ts:428-436,451-468` | `Wait` adds `children` and `trigger: 'close'`; `Ending` adds `question-cancelled`, `worktree-missing` and `source` | `row-lifecycle.md:104-113` |
| 14 | `row-lifecycle.md:321-330` | Eight automation rules | `model.ts:241-277` | `RULE_NAMES` lists 35 rules; the table omits `settle-untyped`, `settle-stalled`, `settle-guard`, `fix`, `fix-exhausted`, `done-check`, `post-merge`, `epic-verify`, `quota-relaunch` and more | `row-lifecycle.md:343-374` (the code has 37 rules, `model.ts:246-285`, not 35) |
| 15 | `thread-endings.md:30,36` | Grammar: `WAITING ON MERGE <ref>` | `work.ts:189,219` | `WAITING ON #N` without `MERGE` is accepted, and `WAITING ON #children` is a sixth kind | `thread-endings.md:41,45-48` |
| 16 | `thread-endings.md:5-36` | The ending is read from prose | `work.ts:303-314` | A typed `docketship_report` (#1075) classifies first; the prose path is a fallback. `rg docketship_report` finds 0 matches in `thread-endings.md` and `row-lifecycle.md` | `thread-endings.md:24-35` |
| 17 | `thread-endings.md:45`; `row-lifecycle.md:158` | Label `...has no after: line` | `present.ts:98` | Label reads `...has no blocked_by link` | `thread-endings.md:57`; `row-lifecycle.md:163` |
| 18 | `thread-endings.md:70` | No detection of a decision disguised as `WAITING ON JAMES:` | `present.ts:434-455` | `jamesStep` parses the JAMES text for approve, merge and done, and `mergeHoldAsked` reads `merge hold` | `thread-endings.md:82` |
| 19 | `state-table.md:97` | `reviewed.json` home is `shared` | `docs/architecture/data-inventory.md:106` | The inventory marks it `machine` and cites `reviewed-store.ts:27` |  |
| 20 | `docs/analysis/2026-10-08-row-state-machine.md:58-70` (deleted in #2026) | A `run` table with `one_open_run` | `src/producer/runtime/storage.ts:16-105` | No `run` table exists; launch outcomes use the `launch` table and `launchPhase` derives the rest. Line 47 of the analysis says `row-lifecycle.md` supersedes it | File deleted; link removed from `row-lifecycle.md:7` |
| 21 | `docs/analysis/2026-10-08-row-state-machine.md:54` (deleted in #2026) | Row status is one pure function `storyState(facts, run, now)` | `facts.ts:133`, `work.ts:479`, `present.ts:470` | Three functions: `storyFacts`, `work`, `present` |  |


## 9. How the machines connect

The story issue, its PR, its thread and its row feed one another. GitHub webhooks and T3 database writes enter on the left. The derive step is pure and has no state of its own. Actions, automation ticks and thread writes feed back to GitHub and T3.

```mermaid
flowchart LR
  subgraph IN["Inputs"]
    GHW["GitHub webhook via relay<br/>relay/src/index.ts:105"]
    SWP["15 min sweep"]
    T3DB["T3 statev2.sqlite write<br/>t3/db-watch.ts:24"]
    LDG["Ledger: launch, automation, snooze<br/>core/model.ts:708-766"]
    POL["Repo policy"]
  end
  subgraph SM["Machines"]
    ISS["Story or epic issue<br/>facts.ts:91, 135"]
    PRM["PR facts<br/>facts.ts:274"]
    THR["T3 thread work<br/>work.ts:479"]
    ROW["Row: busy or idle, section, actions<br/>derive.ts:127, present.ts:469"]
  end
  subgraph OUT["Effects"]
    ACT["POST /api/rows/id:op<br/>packages/hub/src/app.ts:147"]
    AUTO["Automation tick<br/>automation.ts, packages/hub/src/automation-launch-rules.ts"]
    TW["Thread writes: issue-status, gh pr create"]
    GHW2["GitHub writes: label, marker comment, close, merge"]
    T3W["T3 commands: launchThread, message.dispatch, thread.settle, run.interrupt"]
  end
  GHW --> ISS
  GHW --> PRM
  SWP --> ISS
  SWP --> PRM
  T3DB --> THR
  LDG --> THR
  POL --> ISS
  POL --> PRM
  ISS --> ROW
  PRM --> ROW
  THR --> ROW
  PRM -. "closes edge: PR row takes the story thread<br/>derive.ts:336-339" .-> THR
  ISS -. "closing PR makes story in-review<br/>facts.ts:96" .-> PRM
  ROW --> ACT
  ROW --> AUTO
  ACT --> GHW2
  ACT --> T3W
  AUTO --> T3W
  AUTO --> GHW2
  T3W --> T3DB
  T3W --> LDG
  GHW2 --> GHW
  TW --> GHW2
  T3DB -. "thread runs" .-> TW
```

Edges between machines, each with its mechanism:

| Cause | Effect | Mechanism |
|---|---|---|
| A story thread runs `gh pr create` | The story reads `InReview`; a PR row appears and takes the story's busy work | `webhook` `pull_request` `opened`, `facts.ts:99`, `derive.ts:336-343` |
| The PR row reads `Red` | The hub starts a Fix thread for that head sha; the PR row reads busy | tick rule `packages/hub/src/automation-launch-rules.ts:265-223`, `:652-666`; `op` `fix` |
| The Fix thread pushes | The PR reads `Checking`, then `Mergeable`, `NeedsReview` or `Auto` | `webhook` `pull_request` `synchronize`, `check_run` |
| The PR reads `Auto` past `mergesAt` with green checks | The PR merges; GitHub closes the story | `tick` `automation.ts:553-575`; `webhook` `issues` `closed` |
| The story closes | The story row reads `Done`, or `DoneUnseen` while the thread is unseen; `settle-on-done` settles the thread | `facts.ts:20`; `present.ts:204`; `automation.ts:316-334` |
| A thread ends `WAITING ON #N` and the story names `#N` in `blocked_by` | `settle-blocked` settles the thread; the story reads `Blocked` until `#N` closes | `automation.ts:403`; `facts.ts:75-78`; `webhook` `issues` `closed` |
| A thread ends `WAITING ON CHECKS` naming a PR | The thread idles; `wake` sends a message when the PR's progress fingerprint changes | `automation.ts:388`; `perform.ts:486` |
| The last child of an epic closes | The epic reads `Verify`; the hub starts a Verify thread | `facts.ts:146`; `packages/hub/src/automation-launch-rules.ts:247`, `:386-398` |
| The thread parks a question | The story reads `Answer`; `op` `answer` starts a thread that answers it | `facts.ts:107`; `present.ts:239` |
| A launch op or autostart press exceeds the thread cap | The press waits in the start queue; the row reads `Queued (N running)` | `packages/hub/src/row-launch-verbs.ts:674-668`; `start-queue.ts:161` |
