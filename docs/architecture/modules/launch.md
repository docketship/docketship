# launch: turns a button press or an automation pick into one T3 thread with a brief, and records the attempt in a ledger

Paths: `src/launch/` (19 files), `src/launch/start.ts`, `src/launch/launch-spec.ts`, `src/launch/fix-thread.ts`, `src/launch/bind-thread.ts`, `src/core/provider-profile.ts`
Size: 4,724 source lines in 24 files (`launch/` 3,779 in 19, `start.ts` 529, `fix-thread.ts` 205, `launch-spec.ts` 109, `bind-thread.ts` 63, `provider-profile.ts` 39); files importing the modules: `src/launch/` 45 unit, 30 integration, 2 contract; `start.ts` 1 unit, 6 integration; `fix-thread`, `bind-thread` 2 unit; `launch-spec` 1 integration, `provider-profile` 4 unit, 1 integration. Measured with `rg -l "from '(\.\./)+(src/)?<path>"` on `tests/<dir>`.

## Inputs

| Input | Format | Entry point |
|---|---|---|
| Button press `POST /api/rows/{id}:start` (and `:start-new`, `:start-now`, `:retry`, `:answer`) with an op and overrides | `ActionBodySchema` (`src/core/action-request.ts:47`), then `Launch = (option, overrides?, text?) => Promise<ThreadResult>` `src/launch/launch-spec.ts:12` | `packages/hub/openapi.yaml:3386`, `packages/hub/src/row-launch-verbs.ts:38` (`LAUNCH_SPEC`) |
| `POST /api/rows/{id}:bind` (thread, subject) | `bindThread(deps, threadId, subject)` `src/launch/bind-thread.ts:35` | `packages/hub/openapi.yaml:3003`, `packages/hub/src/rows-service.ts:585` |
| Stop press `POST /api/rows/{id}:stop` | the hub sends the `interrupt` command to the agent that holds the thread | `packages/hub/openapi.yaml:2495`, `packages/hub/src/row-thread-verbs.ts:151` |
| Automation picks (autostart, cleanup, fix, done-check, retry) | `AutostartInput`, `FixInput`, `RetryInput` `src/launch/autostart.ts:10,229,483` | `packages/hub/src/automation-launch-rules.ts:15`, `packages/hub/src/automation-launch.ts:16` |
| T3 shell read | `T3Shell` `src/t3/client.ts:25` | `launchShellRead` `src/launch/default-launcher.ts:34` |
| Launch ledger rows | `launch`, `snooze`, `automation` tables in `picker.db` through `SnapshotStore` | `src/launch/ledger.ts:184-245` |
| Shared state store (sqlite) | zod `SharedLaunchSchema`, `SharedAutomationSchema` `src/launch/shared-ledger.ts:16` | `putSharedLaunch` `shared-ledger.ts:55` |
| Shared start queue | zod `RecordSchema` `src/launch/shared-start-queue.ts:9` | `putQueuedPress` `shared-start-queue.ts:33` |
| Launch record `args_json` | `unknown`, narrowed by `readLaunchArgs` `src/launch/start.ts:188` | `src/launch/ledger.ts:198` |
| Model policy, model selector, config | `StarterDeps` `src/launch/start.ts:59` | `createThreadRunner` `src/launch/start.ts:484` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| T3 project registration | `createProject` HTTP | `src/launch/start.ts:142` |
| `orchestration.launchThread` with the brief as `initialMessage` | `LaunchThreadInput` `src/t3/rpc.ts:261` | `src/launch/start.ts:404` |
| `run.interrupt` | `{ commandId, threadId, runId }` | `packages/hub/src/automation/perform.ts:295` (deleted in #4459) |
| `message.dispatch` (typed answer, follow-up) | `DispatchMessageInput` | `src/launch/follow-up-model.ts:45` through `createTurnSender` `src/launch/runners.ts:231` |
| Git worktree and branch (`<prefix>/<id>-<title>`) | `WorktreeTarget` | `placeWorktree` `src/launch/start.ts:342` |
| Launch ledger writes (insert, `setStep`, error, `sent_at`, dismiss) | SQL on `launch` table | `src/launch/ledger.ts:197-245` |
| Thread ids `dk.<base64url(subject)>.<uuid>` | string | `threadIdFor` `src/launch/ids.ts:10` |
| `ThreadResult` to the route | `src/launch/start.ts:117` | `src/launch/runners.ts` factories |
| Adopted binding | `ledger.adopt(threadId, subject, now)` | `src/launch/bind-thread.ts:51` |
| Brief text | markdown string | `spec.messageFor` `src/launch/start.ts:352,375` (see `templates.md`) |

## Formats

| Type | Defined | Runtime schema |
|---|---|---|
| `LaunchRecord`, `AutomationRecord`, `SnoozeRecord` | `src/core/model.ts` (`LaunchRecordSchema`, `AutomationRecordSchema`, `SnoozeRecordSchema`) | zod on the shared path (`shared-ledger.ts:16`); the SQLite path casts rows `as unknown as Row[]` (`ledger.ts:184,211,217`) |
| `LaunchPlan.args` | `unknown` `src/launch/launcher.ts:45` | none; `readLaunchArgs` `start.ts:186` |
| `ActionBody` | `ActionBodySchema` | zod; reused by both queue stores |
| `ProviderProfile` | `src/core/provider-profile.ts:9` | TS only; `profileFor` keys on `instanceId === 'claudeAgent'` or a `claude-` model slug (`provider-profile.ts:34-39`) |
| Thread id | `DK_ID` regex `src/launch/ids.ts:8` | regex |
| Launch failure code | `LaunchFailureCode` (`src/core/model.ts`) | set by `LaunchFailure` `launcher.ts:13` |
| Disabled-provider text | parsed from T3's error by `configBlockOf` (`src/core/config-block.ts:12`) at `src/launch/start.ts:438` | regex |

Types defined twice: none found for the disabled-provider parse; `fd config-block src` lists only `src/core/config-block.ts` (a `config-block` file in `src/launch/` was merged into it in #2013).

## Depends on, used by

- Imports from (files in `src/launch/` that import each directory, `rg -c "from '\.\./<dir>/"`): `src/core` (15 files), `src/util` (3), `src/ports` (3), `src/t3` (3), `src/state` (2), `src/producer` (2: `default-launcher.ts:8`, `ledger.ts:3`), `src/model-select` (2), `src/templates` (1), `src/limits` (1), `src/launch/follow-up-model.ts`, `src/launch/start.ts`, `src/launch/worktree.ts`.
- Imported by (`rg -l "/launch/" src packages`): `packages/hub/src` 19 files, `packages/agent/src` 2, one each from `src/templates`, `src/t3`, `src/onboard`, `src/limits`, `src/frame`, `src/launch/start.ts`, `src/launch/launch-spec.ts`, `src/launch/bind-thread.ts` and `src/github-writes/label-sync.ts`.
- `src/templates/` imports `src/launch/` and `src/launch/` imports `src/templates/`; `src/t3` imports `src/launch/ids.ts` (`thread-index.ts:1`) and `src/launch` imports `src/t3`.

## Documented

| Doc | Match |
|---|---|
| `reqts/row-lifecycle.md` (steps 4 and 5, §3.2, §3.4, §5.1, §5.2, §7.1) | cited by `launcher.ts:13`, `ids.ts:2`, `bind-thread.ts:1`. Not re-read line by line. |
| `reqts/start-queue.md` | Describes `maxThreads` default 4 (`start-queue.ts:11` `DEFAULT_MAX_THREADS = 4`), 202 `{ queued, running }`, the six actions, `start-queue.json` under `stateDir`. Matches the constants read. The queue now has two stores (file, shared state store `shared-start-queue.ts:11`); the spec does not mention the shared store. |
| `reqts/start-retries-failed-launch.md`, `reqts/missing-worktree-threads.md`, `reqts/thread-on-this.md`, `reqts/thread-limits.md` | Not checked. |
| `reqts/inbox-8-fix-button.md` | File exists; cited by `fix-thread.ts:9`. Content not compared. |
| Brief and queue code comments citing `claude-conductor (retired)` | Retired location; no replacement doc. |

No document maps `src/launch/start.ts` steps 1-9 (`STEP_NAMES` `start.ts:100`) to `LaunchRecord.step` values.

## Clarity

Grade 3 of 5.

1. `src/launch/autostart.ts` (546 lines) holds the automation rules: autostart, epic verify, cleanup, fix, done-check, retry, restore (`autostart.ts:36-520`). None of it launches; it chooses what to launch. The name and directory hide that it is the rule engine.
2. `src/launch/start.ts` (512 lines) runs a 9-step sequence (`STEP_NAMES` `:100`) through `createThreadRunner` (`:483`). Each step is a named function (`prepareAttempt` `:357`, `launchThread` `:385`), and the steps share one `AttemptContext` (`:262`) plus `Prepared` (`:277`), `RunnerSpec` (`:168`), `LaunchArgs` (`:181`) and `AttemptTimer` (`:227`).
3. `src/launch/start.ts:388-444` retries a launch on another provider instance by regex-matching T3's refusal text (`errors.ts:25`, `core/config-block.ts:9`).
4. `src/launch/runners.ts:236` `ANSWER_FOOTER` and the prose in `runners.ts` are strings embedded in launch code; the briefs live in `src/templates/`.
5. `src/launch/ledger.ts` casts SQL rows (`:184,211,217`) and `args` is `unknown` from insert to read, so no type says what a Retry replays.
6. `shared-start-queue.ts` (448) copies the follow-the-log loop (`src/state/follow-log.ts`); prior review item 16 names three copies. Not re-counted here.
7. `src/launch/launch-spec.ts:58-109`: one table row per op; this is the clearest file in the set. `overrides: 'requested' | 'none'`, `focus`, `newThread` are booleans per op, documented at `launch-spec.ts:32-39`.
8. `provider-profile.ts:34-39`: provider choice keys on a string prefix (`claude-`).
9. Test timing constants `CONFIRM_READS`, `CONFIRM_INTERVAL_MS` and `realSleep` (`start.ts:104-106`) sit in production code for the listing confirm loop.

## Tests

At the boundary: `tests/integration/start-*.test.ts` (starter through fake T3 and git), `tests/unit/launcher.test.ts` (21 KB, ledger and lock through ports), `tests/unit/launch-ledger.test.ts` (SQL against `openSnapshotStore(':memory:')`, line 9), `tests/contract/t3.contract.test.ts:54` (starter against a real T3).

Against internals: `tests/unit/launch-phase.test.ts`, `launch-ids.test.ts`, `launch-quota.test.ts` (pure functions), `tests/unit/launch/autostart*.test.ts`. `rg -c "toHaveBeenCalledTimes|toHaveBeenCalledWith" tests/unit/launch` returns 6 matches in total, so call-count coupling is low here.

Prune candidates: none shown by call-count. `tests/unit/start-starter-routing.test.ts` (20 KB) and `start-starter.test.ts` (32 KB) overlap in setup; whether they assert the same behaviors was not checked.

## Lean-down

| Candidate | Evidence |
|---|---|
| Move `src/launch/autostart.ts` to `packages/hub/src/automation/` | callers `packages/hub/src/automation-launch-rules.ts:24`, `packages/hub/src/automation-launch.ts:13`, `packages/hub/src/row-launch-verbs.ts:29`, `packages/hub/src/rows-service.ts:18`, `packages/hub/src/launch-pool.ts:10`, `src/launch/start.ts:25`, `src/frame/supply.ts:4`, `src/templates/briefs.ts:7`. Rename, not delete. |
| `launch-environment.ts` (8 lines) and `config-block.ts` in `src/launch/` | Both deleted in #2013. `environmentIdOfArgs` now lives in `src/t3/environments.ts:8`; the disabled-provider parse is `src/core/config-block.ts`. |
| `deleteThread` use in launch | none; `rg "deleteThread" src/launch src/launch/start.ts` finds no caller. |

## Questions for James

- Should `autostart.ts` and its siblings leave `src/launch/`, since they select work and do not start it?
- Does the Start queue need two stores (file and shared sqlite store), or can a single machine use the shared interface over SQLite as `state` already does?
- Is the Retry replay of `args_json` a supported contract, so `LaunchPlan.args` gets a zod schema?
