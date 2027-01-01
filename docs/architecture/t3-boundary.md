# T3 boundary: every call docketship makes to T3, the thread-ending grammar, and what the hooks touch

Branch `story/architecture-review`. Every `file:line` below comes from a command run on this worktree on 2026-11-03. The prior review items 5, 6, 10 and 17 (`docs/analysis/2026-10-29-v1-architecture-review.md`) are re-checked in the last section.

## Calls to T3

`T3Client` (`src/t3/client.ts:90`) is the interface for the HTTP and WebSocket calls. The other rows reach T3 around it (SQLite, files, DevTools, `open`).

### HTTP to the T3 server

| # | Transport | Method or path | Request type | Response type | Runtime schema | Called at |
|---|---|---|---|---|---|---|
| H1 | HTTP GET | `/.well-known/t3/environment` | none | `EnvironmentSchema` `src/t3/client.ts:14` | zod | `client.ts:148` |
| H2 | HTTP GET (worker thread) | `/api/orchestration/shell`, header `x-t3-orchestration-protocol: 2` | none | `ShellSchema` `client.ts:21` | zod | `client.ts:155` |
| H3 | HTTP GET (worker thread) | `/api/orchestration/shell`, same header | none | `RemoteShellSchema` `client.ts:56` (thread shape `client.ts:34`) | zod | `client.ts:156` |
| H4 | HTTP GET (worker thread) | `/api/orchestration/threads/:id` | none | `RemoteThreadDetailSchema` `client.ts:64` | zod | `client.ts:157-158` |
| H5 | HTTP GET (worker thread) | `/api/orchestration/threads/:id` | none | `MessageReceiptSchema` `client.ts:70` | zod | `client.ts:159-160` |
| H6 | HTTP POST | `/api/projects/mutate` (`project.create`) | `createProjectRequest` `src/t3/rpc.ts:331` | `ProjectSchema` `client.ts:83` | zod | `client.ts:172` |
| H7 | HTTP POST | `/api/auth/websocket-ticket` (before every RPC below) | bearer header only | `WsTicketSchema` `rpc.ts:330` | zod | `rpc.ts:333`, `rpc.ts:390` |
| H8 | HTTP GET | `/health` | none | status code only, body cancelled | none | `src/t3/environment-health.ts:46` (deleted in #2368); the agent now sends a `health` message from the result of its T3 read (`packages/agent/src/agent.ts:204-209`) |

H2 and H3 hit the same path and parse different field subsets of one 3.7 MB body (`client.ts:27`). H4 and H5 hit the same path likewise.

### WebSocket RPC on `/ws` (Effect RPC, JSON)

One socket per call (`rpc.ts:390`, `run`). `PickerRpcGroup` (`rpc.ts:171`) declares five RPC tags; `orchestration.dispatchCommand` carries five command types.

| # | RPC tag | Command type | Request type | Response type | Runtime schema | Wrapper |
|---|---|---|---|---|---|---|
| R1 | `orchestration.launchThread` `rpc.ts:123` | none | `launchThreadRequest` `rpc.ts:214` | `LaunchThreadResult` schema (`projection: Unknown`) | Effect Schema on `success` | `rpc.ts:400` |
| R2 | `orchestration.dispatchCommand` `rpc.ts:129` | `thread.delete` | `deleteThreadRequest` `rpc.ts:292` | `{ sequence }` | Effect Schema | `rpc.ts:409` |
| R3 | same | `thread.settle` | `settleThreadRequest` `rpc.ts:297` | `{ sequence }` | Effect Schema | `rpc.ts:417` |
| R4 | same | `message.dispatch` | `dispatchMessageRequest` `rpc.ts:302` | `{ sequence }` | Effect Schema | `rpc.ts:425` |
| R5 | same | `run.interrupt` (`holdQueue: true`) | `interruptRunRequest` `rpc.ts:318` | `{ sequence }` | Effect Schema | `rpc.ts:433` |
| R6 | same | `thread.pull-request.watch` (`watching: false`) | `unwatchPullRequestRequest` `rpc.ts:287` | `{ sequence }` | Effect Schema | `rpc.ts:441` |
| R7 | `scheduledTasks.list` `rpc.ts:143` | none | `{}` | `{ tasks }` | Effect Schema | `rpc.ts:449` |
| R8 | `scheduledTasks.delete` `rpc.ts:149` | none | `{ id }` | `{ id }` | Effect Schema | `rpc.ts:458` |
| R9 | `server.getHostResources` `rpc.ts:165` | none | `{}` | `HostResources` | Effect Schema | `rpc.ts:466` |

R7 has a SQLite fallback. T3 0.1.5-nightly answers `Unknown request tag`, and `withScheduledTasksFallback` (`src/t3/scheduled-tasks-db.ts:33`) matches that substring in `error.message` (`:41`) and reads the `scheduled_tasks` table instead. `createT3Client` applies it only when `localDbPath` is set, which only the agent's local client does (`localT3Client`, `packages/agent/src/t3-live.ts`; docketship#4375).

Callers outside `src/t3/` (from `rg` on `src/`):

| Client method | Caller |
|---|---|
| `launchThread` | `src/launch/start.ts:401`, `src/host/theme-setup.ts:181` |
| `settleThread` | `packages/hub/src/automation/delivery.ts:64,69,77 (deleted in #4459)`, `packages/hub/src/automation/archive.ts:99 (deleted in #4459)`, `src/host/theme-setup.ts:243` |
| `dispatchMessage` | `src/launch/follow-up-model.ts:45` |
| `interruptRun` | `packages/hub/src/automation/perform.ts:295` (deleted in #4459) |
| `unwatchPullRequest`, `deleteScheduledTask`, `listScheduledTasks` | `packages/hub/src/automation/perform.ts:187-211`, `packages/hub/src/automation/run.ts:83 (deleted in #4459)` |
| `hostResources` | `packages/agent/src/t3-live.ts:50` |
| `createProject` | `src/launch/start.ts:149` |
| `deleteThread` | no caller in `src/` outside `src/t3/` (only `tests/contract/` and `tests/helpers/model-table-run.ts:76` call it) |

### Reads that bypass `T3Client`

| # | Transport | Target | Type and validation | Entry |
|---|---|---|---|---|
| S1 | SQLite read-only | `statev2.sqlite`, 8 tables `orchestration_v2_projection_{threads,runs,run_attempts,messages,turn_items,runtime_requests,subagents,provider_threads}` | `T3Rows` (`src/t3/db.ts:8`), cast per reader; no zod at the read. 27 query builders in `db.ts:45-382` | `src/t3/db.ts:23` (`openT3Db`) |
| S2 | SQLite read-only | `scheduled_tasks` table in the same file | `as Array<{ task_id; title; thread_id }>`, no zod | `src/t3/scheduled-tasks-db.ts:11` |
| S3 | file | `~/.t3/userdata/server-runtime.json` | `RuntimeSchema` zod | `src/t3/runtime-url.ts:9`, `:36` |
| S5 | file | `~/.t3/caches/<instance>.json` | `CacheFileSchema` zod loose | `src/t3/provider-cache.ts:38`, `:75` |
| S6 | file | `~/.t3/userdata/` environment id file | no source reads it (the reader `ThreadIndex.environmentId` is gone) | none |
| S7 | HTTP GET + WebSocket (CDP) | T3 Electron DevTools port, `/json/list` then `Runtime.evaluate` for the theme | `TargetsSchema` `src/t3/devtools.ts:36`, `CdpReplySchema` `src/t3/devtools.ts:40`, both zod | `src/t3/devtools.ts:16`, `:89` |
| S8 | HTTP | T3 Connect relay: `GET /v1/environments`, `POST /v1/environments/:id/connect` (DPoP) | `ListSchema` `src/t3/t3-connect.ts:14`, `ConnectSchema` `:19`, zod `.parse` | `t3-connect.ts:61`, `:66`, `:69` |
| S9 | CLI | `open -a <app> t3code://threads/<env>/<thread>` | no response read | `src/t3/open-thread.ts:19` |

Four modules open T3's SQLite outside `src/t3/`: `packages/agent/src/source/t3-source.ts:105,523,536`, `src/producer/common/t3db.ts:67`, `src/audit/t3-source.ts:29`, `src/cli/commands/worktree-cleanup-cli.ts:46,54`. Each maps rows on its own.

### Totals

| Transport | Distinct calls | Runtime-validated at the boundary |
|---|---|---|
| HTTP to T3 server | 8 (H1-H8) | 7 zod; H8 reads status only |
| WebSocket RPC | 9 (R1-R9, 5 tags) | 9 declared with Effect Schema `success`; no test decodes a live response outside `tests/contract/` |
| SQLite | 2 (S1, S2) | 0 |
| Files | 4 (S3-S6) | 2 zod (S3, S5) |
| DevTools (CDP) | 2 (S7) | 2 zod |
| T3 Connect | 2 (S8) | 2 zod |
| CLI | 1 (S9) | no response |
| Total | 27 | 13 zod + 9 Effect Schema; 5 unvalidated (H8, S1, S2, S6, S9) |

Three places match T3 error text with regexes: `src/t3/errors.ts:25-26` and `src/core/config-block.ts:9` both parse `Provider instance "<id>" is disabled for project <id>`; `src/t3/rpc.ts:381` matches the RPC failure `_tag` against `/socket|rpcclient|transport|timeout|closed|disconnect|interrupt/i`; `src/t3/scheduled-tasks-db.ts:41` matches `Unknown request tag`.

## Thread-ending grammar

### Where threads report status

| Channel | Text a thread writes | Written by |
|---|---|---|
| Settle banner | `YOU CAN SETTLE THIS ISSUE NOW.` on its own line | `src/templates/_contract.md:8` |
| `EXIT: done` | accepted by the parser; no template tells a thread to write it | `src/core/work.ts:195` |
| `WAITING ON <KIND>` last line, 7 forms | `CHECKS`, `MERGE <ref>`, `#N`, `#children`, `JAMES`, `PERSON @login`, `UNTIL <date>` | `_contract.md:22-28` |
| AskUserQuestion | a T3 `user_input` runtime request, read from SQLite, not from text | `src/t3/db.ts:416` (`pendingUserInputQuery`) |
| `docketship_report` JSON block or line on the issue | `state`, `waitsOn`, `ref` | no template, skill, or command instructs a thread to write it (`rg docketship_report src/templates tools hooks commands` finds nothing) |

### Parsers

Parsers of thread text:

| # | Input read | File:line |
|---|---|---|
| P1 | Newest assistant message: five `WAIT_*` regexes, `#children`, `lastWaitingLine`, `SETTLE_NOW`, `EXIT_DONE` | `src/core/work.ts:188-195`, `:206-211`, `:219`, `:319`, `:348` |
| P2 | Newest assistant message: any `WAITING ON` line holds a hand action | `src/core/hand-actions.ts:116` |
| P3 | Last line: `WAITING ON CHECKS` triggers a PR wake | `packages/hub/src/automation/delivery.ts:298 (deleted in #4459)` |
| P4 | Transcript: last line starts `WAITING ON` (after a wake) | `src/hooks/goal-stop-cap.ts:93` |
| P5 | Transcript: last line equals the banner or starts `WAITING ON JAMES:` | `src/hooks/goal-stop-cap.ts:98`, `:112` |
| P6 | Issue text: `docketship_report` fenced block or line | `packages/hub/src/github-read/github-source.ts:95-96`; consumed at `src/core/work.ts:303-314` |

Parsers of the marker text the hub itself writes (`WAITING ON <x> (thread <id>)`), which duplicate the grammar a second time:

| # | File:line |
|---|---|
| M1 | `src/core/automation.ts:60-62` |
| M2 | `src/core/facts.ts:69`, `:76` |
| M3 | `src/launch/autostart.ts:32` |
| M4 | `packages/hub/src/github-read/github-source.ts:166` |

Writer of that marker: `src/core/automation.ts:56` and `packages/hub/src/automation/perform.ts:28`.

Count: 6 parsers of thread text in 5 files (`work.ts`, `hand-actions.ts`, `delivery.ts`, `goal-stop-cap.ts`, `github-source.ts`) plus 4 parsers of the derived marker in 4 files.

### Copies of the grammar text

| # | Copy | File:line |
|---|---|---|
| C1 | Contract partial, banner plus seven forms | `src/templates/_contract.md:8-19` |
| C2 | Nudge for a watched thread | `src/t3/ending.ts:2` |
| C3 | Nudge for an autostarted thread | `src/t3/ending.ts:9` |
| C4 | Missing-ending question shown on the row | `MISSING_ENDING_QUESTION` in `src/t3/ending.ts` (deleted in chore/docketship-audit-cleanup; no source file read it) |
| C5 | Wait-rule fragments | `src/templates/brief-lines.ts:14,16,26,28` |
| C6 | Verify-auto brief ends `WAITING ON #children` or `WAITING ON JAMES:` | `src/templates/verify-issue-auto.md:11` |
| C7 | Cleanup brief banner | `src/templates/cleanup-repo.md:16` |
| C8 | Conductor skill | `skills/docketship-conductor/SKILL.md:99` (deleted in chore/docketship-audit-cleanup) |
| C9 | Maintainer runbook, banner only | `docs/contributing/maintainer-runbook.md:127` |
| C10 | Spec | `reqts/thread-endings.md:23-36` |

Ten copies were counted; C8 is deleted, so nine remain. C1 reaches the thread through `{{contract}}` in `start-goal-issue.md` and `wake.md`.

Drift found in this run:

| Where | Says | Code says |
|---|---|---|
| `reqts/thread-endings.md:23-36,51,57` | five kinds | `_contract.md:22-28`: seven forms (`#N` and `#children` added later) |
| `src/templates/wake.md:3-5` | n/a | each Wake re-sends `{{workRules}}` (1,242 words) and `{{contract}}` (1,058 words) |

## What the hooks and commands read and write

| Hook | Event | Reads | Writes | HTTP | `gh` |
|---|---|---|---|---|---|
| `ask-gate` (`src/hooks/ask-gate.ts`, shim `hooks/ask-gate.sh`) | PreToolUse, matcher AskUserQuestion | stdin hook JSON; transcript head and tail through `readTranscriptTail` (`src/hooks/stop-transcript.ts:64`, `ask-gate.ts:296-299`); prose anchors `Policy: merge=true` (`ask-gate.ts:213`) and `Merge: allowed\|held` (`:219`) | `<os.tmpdir()>/docketship-ask-gate/<session>.json` denial counts (`ask-gate.ts:278`, `:316`); stdout deny or allow JSON | none | none |
| `goal-stop-cap` (`src/hooks/goal-stop-cap.ts`, shim `hooks/goal-stop-cap.sh`) | Stop | stdin hook JSON; transcript tail; brief anchor `this story's record:` (`:40`); `<stateDir>/goal-stop-fingerprints/<key>` (`:242-247`); `DOCKETSHIP_HUB_URL`, `DOCKETSHIP_HUB_TOKEN`, `DOCKETSHIP_GH_BIN` | fingerprint file (`:254`); stdout `{"continue": false}` | `POST <hub>/api/limits/budget:turn` (`src/budget/story-budget.ts:359-360`), zod `TurnAnswerSchema` (`src/budget/story-budget.ts:349`), route `packages/hub/src/budget-service.ts:16` | `gh api --paginate <issue>/comments`, `gh api <issue>` (`goal-stop-cap.ts:191,195`); `gh api graphql` goal-state query (`:238`) |
| `commands/dag.md` | slash command | runs `~/.claude/bin/conductor-dag tree --check` and `pick` | none | none | indirect, through the script (deleted in chore/docketship-audit-cleanup) |
| `commands/next.md` | slash command | runs `~/.claude/bin/next`; then `docketship bind` (`src/launch/bind-thread.ts`) | none directly | none | `gh issue list`, `gh issue view` named in the command text (deleted in chore/docketship-audit-cleanup) |
| `commands/status.md` | slash command | runs `~/.claude/bin/conductor-threads` | none | none | indirect (deleted in chore/docketship-audit-cleanup) |

Registration: `~/.claude/settings.json:222` (`ask-gate.sh`) and `:295` (`goal-stop-cap.sh`). Both files in `~/.claude/hooks/` are symlinks into `hooks/` of one checkout, so the branch checked out in that worktree decides what runs, not the branch under review. `docketship hooks install` (`src/hooks/install.ts:127`) creates the links and registers them. The three files in `commands/` are copies at `~/.claude/commands/` (`diff` shows them identical today); no installer under `launchd/` links them. The scripts the commands call live in `tools/conductor/bin/` (`conductor-dag`, `conductor-threads`, `next`), symlinked from `~/.claude/bin/`. (deleted in chore/docketship-audit-cleanup)

## Contract-test coverage

Files: `tests/contract/t3.contract.test.ts` (skipped unless `T3_CONTRACT_URL` and `T3_CONTRACT_TOKEN` are set), `t3-contract-record.test.ts`, `t3-contract-replay.test.ts`, `model-table.contract.test.ts` (needs `T3_CONTRACT_MODEL_TABLE=1`). The recorded fixture `tests/fixtures/t3-contract/responses.json` holds 6 calls: `assertProtocol`, `createProject`, `deleteThread`, `environment`, `launchThread`, `shell`.

| Call | Covered by | Notes |
|---|---|---|
| H1 environment | `t3.contract.test.ts:30` | recorded |
| H2 shell | `t3.contract.test.ts:46` | recorded |
| H3 threadShell | `tests/helpers/model-table-run.ts:42` (model-table job) | not in the fixture |
| H6 createProject | `t3.contract.test.ts:45` | recorded |
| H7 ticket, R1 launchThread | `t3.contract.test.ts:54` via `createStarter` | recorded |
| R2 deleteThread | `t3.contract.test.ts:74` | recorded |
| R3 settleThread | `model-table-run.ts:70` | not recorded; never mapped to a live T3 outside the model-table job |
| H4 threadDetail, H5 messageReceipt | none | a T3 change to `projection.runtimeRequests` or `projection.messages` passes every test |
| R4 dispatchMessage, R5 interruptRun, R6 unwatchPullRequest | none | |
| R7 scheduledTasks.list, R8 scheduledTasks.delete | none | R7 already failed on a real T3 (`scheduled-tasks-db.ts:1`) |
| R9 getHostResources, H8 health | none | |
| S1-S6 SQLite and files | none | 4 test files hand-write `CREATE TABLE orchestration_v2_projection_*` (`tests/unit/shell/t3-source.test.ts`, 3 integration files), so a projection column rename passes |
| S7 DevTools, S8 Connect, S9 open | none | unit tests only |

`.github/workflows/contract-nightly.yml:15-16` runs nightly at 03:30 and records fixtures; item 10 of the prior review is built. The pinned t3code commit in the fixture file is `337c5858c33bc7f8f6dfd391a2c279fa0f7e4d17`.

HTTP is tested with MSW in `tests/integration/t3-client.test.ts` (15 cases). The WebSocket path is exercised only for failure and timeout in `tests/integration/t3-request-deadline.test.ts` (6 cases, a stub `/ws` upgrade that never completes). A successful RPC round trip through `rpc.ts:390` has no test outside the contract run. `tests/unit/rpc.test.ts` asserts the request payload builders and the two error classifiers (`describeCause`, `isDefiniteRejection`).

## Prior review items, re-checked

| Item | Prior claim | State on this branch |
|---|---|---|
| 5 | Status travels as prose parsed by regexes | Still true for threads: P1-P5 are regexes. A typed report path exists (`work.ts:303`, `github-source.ts:92`) with no writer in any template. |
| 6 | The brief assumes Claude | `ProviderProfile` exists (`src/core/provider-profile.ts:34`); `profileFor` is used at `src/launch/start.ts:374,415`. A non-Claude launch re-renders the brief. |
| 10 | Contract test never runs in CI | Built: nightly workflow plus recorded fixtures. Coverage is 6 of 28 calls. |
| 17 | Grammar in five copies; briefs re-send about 2,250 words | Now 10 copies. `_contract-autostart.md` no longer exists (the contract takes `{{decisionEnding}}`). `wake.md` still re-sends both partials. |
