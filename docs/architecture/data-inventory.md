# Data inventory: every persistent store, who touches it, and where config comes from

Scope: `src/`, `hooks/`, `commands/`, `scripts/`, `tools/`, `launchd/`. Evidence: `rg` and file reads in the worktree on branch `story/architecture-review`, 2026-11-03. No real state database was opened.

Status, 2026-11-10. PR #2850 deleted the bridge server (`docketship serve`, launchd `docketship-bridge`, wiring in `src/server/wire-*.ts`), `src/sync/` and `src/dev.ts` (deleted in #2368), so rows for stores only that code used are removed. In the state store tables the Process column names `hub`, the `docketship hub serve` process (`packages/hub/src/serve-live.ts`), which imports the same `src/state/` and `src/launch/` modules. The hub's own `hub:`-prefixed keys (`packages/hub/src/prefixed-store.ts:5`, `packages/hub/src/thread-store.ts`) are not inventoried here. In the sqlite and file tables a Process of `bridge` is the bridge deleted in #2368; the line numbers in those rows date from 2026-11-03.

Legend. "Shared" means every process that points at the same sqlite store file sees the value; with a `memory:` store URL the same code uses `createMemoryStateStore()` (lost on restart) unless a row says otherwise. Record sets, logs and keys are rows of the `records`, `log` and `kv` tables, each with a JSON text value (`src/state/sqlite-state-store.ts:9-11`). "Validated" means a zod schema or a hand-written type guard runs on every read.

## Store count by kind

| Kind | Count |
|---|---|
| State store record sets | 10 |
| State store logs | 7 |
| State store keys, leases and counters | 9 |
| sqlite tables in `picker.db` | 10 |
| sqlite tables in `state.db` | 3 |
| JSON, text and lock files written by docketship code or its launchd jobs | 21 |
| Directory and append-log stores (`tools/conductor`) | 2 (deleted in chore/docketship-audit-cleanup) |
| Browser `localStorage` key groups | 1 |
| T3's own sqlite database (read only) | 1 |
| Total | 64 |

## State store (via `StateStore`, `src/ports/state-store.ts:125`)

The backend that opens the sqlite file is `createSqliteStateStore` (`src/state/sqlite-state-store.ts:25`), reached through `openStateStore` (`src/state/open-state-store.ts`). Only the hub opens it in the product path (`packages/hub/src/serve-live.ts:461`); the `mirror` CLI opens it too (see "Direct access outside the hub").

### Record sets

| Store | Kind | Schema type | Validated | Scope | Writers | Readers | Process |
|---|---|---|---|---|---|---|---|
| `prefs` | record set | `PrefRecordSchema` `packages/hub/src/settings-services.ts:28` | yes (`readSharedPrefs`, `:31`) | shared | `packages/hub/src/row-writes.ts:172-176` | `settings-services.ts:31` | hub |
| `epic_phase_log` | record set | `EpicPhaseRow` `packages/hub/src/epic-phase.ts:12` | yes (`:32`) | shared | `epic-phase.ts:57` | `epic-phase.ts:41` | hub |
| `usage-readings` | record set | `StoredAccountUsage` guard `isStored` (`src/usage/store.ts:43`) | yes (filter on read) | shared | `src/usage/store.ts:73` | `src/usage/store.ts:49` | hub |
| `seen` | record set | `SeenRecordSchema` `src/state/seen-store.ts:13` | yes (`:36`) | shared | `src/state/followed-records.ts:139,144` | `followed-records.ts:82,116` | hub |
| `launch` | record set | `SharedLaunchSchema` `src/launch/shared-ledger.ts:35` | yes (`:128,163,228,425`) | shared | `shared-ledger.ts:130,171,308,427` | `shared-ledger.ts:128,154,278,345` | hub |
| `snooze` | record set | `SnoozeRecordSchema` (used at `shared-ledger.ts:183`) | yes (`:183,252`) | shared | `shared-ledger.ts:191,308,461,467` | `shared-ledger.ts:155,279,345` | hub |
| `automation` | record set | `SharedAutomationSchema` `shared-ledger.ts:29` | yes (`:201,264`) | shared | `shared-ledger.ts:140,208` | `shared-ledger.ts:156,280,345` | hub |
| `start-queue` | record set | `RecordSchema` `src/launch/shared-start-queue.ts:9` | yes (`:38,47`) | shared | `shared-start-queue.ts:33,43,46` (through `packages/hub/src/row-writes.ts`) | `shared-start-queue.ts:18,37`; `packages/hub/src/ledger-sync.ts:10` | hub |
| `thread-records` | record set | `ThreadRecordSchema` `packages/hub/src/ledger-sync.ts:166` | yes (`ledger-sync.ts:220`) | shared | none: the publisher in `src/state/thread-record.ts` (deleted in chore/docketship-audit-cleanup) was the only writer | `packages/hub/src/ledger-sync.ts:217` | hub |
| `gh:<repo>:issues` | record set | `MirrorIssue` (`src/github-mirror/state-store-mirror.ts:11` type guard) | yes (hand-written guard, `:10-15`) | shared | `state-store-mirror.ts:81,106` | `state-store-mirror.ts:65,112` | hub, `mirror` CLI |
| `gh:<repo>:prs` | record set | `MirrorPr` (guard `state-store-mirror.ts:17`) | yes (hand-written guard) | shared | `state-store-mirror.ts:81,106` | `state-store-mirror.ts:65` | hub, `mirror` CLI |
| `gh:repos` | record set | `string` (lower-case repo name) | yes (`state-store-mirror.ts:57`) | shared | `state-store-mirror.ts:58` | `state-store-mirror.ts:57` | hub, `mirror` CLI |

### Logs

| Store | Kind | Schema type | Validated | Scope | Writers | Readers | Process |
|---|---|---|---|---|---|---|---|
| `prefs:changes` | log | none (`PREFS_LOG` `src/state/shared-prefs.ts:4`) | no | shared | `packages/hub/src/row-writes.ts` (`PREFS_LOG` in `WRITABLE_LOGS`) | none in `src` | hub |
| `seen:changes` | log | `ChangeSchema` `followed-records.ts:9` | yes (`:111`) | shared | `followed-records.ts:55` | `followed-records.ts:81,101` | hub |
| `ledger:changes` | log | `ChangeSchema` `shared-ledger.ts:30` | yes (`:337`) | shared | `shared-ledger.ts:108,214` | `shared-ledger.ts:276,328` | hub |
| `start-queue:changes` | log | `ChangeSchema` `shared-start-queue.ts:19` | no (the hub only appends `{ key }`) | shared | `shared-start-queue.ts:38` (`announceQueueChange`) | not searched | hub |
| `gh:changes` | log | `MirrorChange` guard `state-store-mirror.ts:27` | yes | shared | `state-store-mirror.ts:136` | `state-store-mirror.ts:138` | hub without a hub store, `mirror` CLI (a hub with one keeps the log in `mirror_changes`, #5591) |
| `activity` | log | `ActivityEntry` guard `src/activity/sample.ts:50` | yes (type guard) | shared | `packages/hub/src/frame-samples.ts:52` | `sample.ts:57` | hub |
| `story-budget:<story>` | log | `EntrySchema` `src/budget/story-budget.ts:38` | yes (`:61`) | shared | `story-budget.ts:159-194` | `story-budget.ts:151` | hub |

### Keys, leases and counters

| Store | Kind | Schema type | Validated | Scope | Writers | Readers | Process |
|---|---|---|---|---|---|---|---|
| `gh:<repo>:mirror-meta` | key | `MirrorMeta` guard `state-store-mirror.ts:23` | yes (hand-written guard) | shared | `state-store-mirror.ts:124` | `state-store-mirror.ts:121` | hub without a hub store, `mirror` CLI (a hub with one keeps the meta in `mirror_meta`, #5591) |
| `effect:<subject>:<kind>:<instance>` | fenced claim | `FencedClaim` `src/ports/state-store.ts:80` | no (`fencedClaim` reads `claim.epoch` only, `src/state/sqlite-state-store.ts:79-83`) | shared (memory under `memory:`) | `src/state/effect-claims.ts:95,104,111` | `effect-claims.ts:132` (probe) | hub |
| `fence:epoch` | counter | number (`state-store.ts:77`) | no | shared | `claimFenced` `src/state/sqlite-state-store.ts:115-122` | same function | hub |
| `verify:<repo>#<pr>@<sha>` | key and lease | `{ done, at }` literal (`packages/hub/src/agent-check.ts:79`) | no (`!== undefined` check, `:100`) | shared (memory under `memory:`) | `agent-check.ts:76,99,102` | `agent-check.ts:98` | hub |
| `story-budget-park:<story>:<window>` | key | holder string | no | shared | `story-budget.ts:162` | `story-budget.ts:162` (`setIfAbsent`) | hub |
| `story-budget-run:<story>:<thread>:<n>` | key | holder string | no | shared | `story-budget.ts:189` | `story-budget.ts:189` | hub |
| `start-queue:claim:<key>` | lease | holder string | no | shared | `packages/hub/src/row-writes.ts:236-238` (`withPressClaim`) | same | hub |

The hub's `relay:owner` lease (`packages/core/src/relay-owner.ts:5`) and its automation-class owner leases (`packages/core/src/automation-owner.ts:119`) are not inventoried here. The `sync:lease` default key of `createSyncLease` (`packages/core/src/lease.ts:35`) has no caller outside `lease.ts`. The `sync:status` record and its `readSyncStatus` and `writeSyncStatus` had no caller either; they were deleted in chore/docketship-audit-cleanup.

## sqlite

### `picker.db` at `<stateDir>/picker.db` (schema `src/producer/runtime/storage.ts:15-105`)

Before #2368 a bridge process wrote this file through `openLedgerStore`, which no source or test calls any more. The agent opens the file read-only (`packages/agent/src/local-sync.ts:2`, `packages/agent/src/sync-live.ts:15`). No sqlite row is parsed with a schema; rows are cast with `as unknown as Row` (`src/launch/ledger.ts:184,206,211,217`).

| Store | Kind | Schema type | Validated | Scope | Writers | Readers | Process |
|---|---|---|---|---|---|---|---|
| `snapshot` | table | DDL `storage.ts:10`; body parsed by caller | no | machine | none (the held-state writer `createHeldStore` is gone) | `explain-cli.ts:325` | `explain` CLI reads |
| `thread_subject` | table | DDL `storage.ts:22` | no | machine | `storage.ts:197` | `storage.ts:206`, `packages/agent/src/source/ledger.ts:62`, `src/launch/ledger.ts:261` | bridge |
| `launch` | table | DDL `storage.ts:29`; `LaunchRecordSchema` `src/core/model.ts:993` | no (rows cast) | machine (newest record copied to the state store `launch` set) | `src/launch/ledger.ts:198-260` | `ledger.ts:184-217`, `packages/agent/src/source/ledger.ts:28` | bridge; `audit-daily`, `explain` read |
| `automation` | table | DDL `storage.ts:47`; `AutomationRecordSchema` `core/model.ts:748` | no (`parsePayload` guards the payload column, `ledger.ts:104`) | machine (copied to the state store `automation` set) | `ledger.ts:301-321` | `ledger.ts:281` | bridge; `audit-daily`, `explain` read |
| `sent_model` | table | DDL `storage.ts:62` | no (`JSON.parse(...) as`, `ledger.ts:270`) | machine | `ledger.ts:275` | `ledger.ts:268` | bridge |
| `snooze` | table | DDL `storage.ts:69` | no | machine (follows the state store `snooze` set when one exists, `shared-ledger.ts:259`) | `ledger.ts:329,335` | `ledger.ts:324` | bridge |
| `snooze_import` | table | DDL `storage.ts:76` | no | machine | none found (`rg snooze_import src packages` matches only the DDL) | none found | bridge |
| `row_log` | table | DDL `storage.ts:79` | no (`JSON.parse(...) as`, `packages/hub/src/rows/row-log.ts:267,297`) | machine | `packages/hub/src/rows/row-log.ts:164,168` | `row-log.ts:266,289,340`; `audit/ledger-source.ts:16`; `audit/threads-report.ts:211`; `explain-cli.ts:277,278`; `row-log-audit-cli.ts:201` | bridge; `audit`, `audit-daily`, `explain`, `row-log audit` read |
| `row_log_state` | table | DDL `storage.ts:89` | no (`JSON.parse(...) as`, `row-log.ts:277`) | machine | `row-log.ts:197` | `row-log.ts:274` | bridge |
| `seen` (retired) | table | DDL `storage.ts:96` | no | machine | none found (`rg "INTO seen"` returns no match in `src/`) | none found (`rg "FROM seen" src packages` returns no match) | bridge |

### `state.db` (opened when the state store URL is `sqlite:<path>`, `src/state/open-state-store.ts`; schema `src/state/sqlite-state-store.ts:9-11`)

Before #2368 a bridge process opened `<stateDir>/state.db` for the `seen` record set when no shared store URL was set. `openStateStore` accepts a `sqlite:<path>` URL, and `docketship state copy` copies between stores (`src/cli/commands/state-copy-cli.ts:2`). Values are JSON text, read through the `StateStore` interface, with caller-side validation.

| Store | Kind | Schema type | Validated | Scope | Writers | Readers | Process |
|---|---|---|---|---|---|---|---|
| `kv` | table | DDL `sqlite-state-store.ts:10` | no (caller) | machine | `sqlite-state-store.ts:23` | same | bridge |
| `records` | table | DDL `sqlite-state-store.ts:11` | no (caller) | machine | same | same | bridge |
| `log` | table | DDL `sqlite-state-store.ts:12` | no (caller) | machine | same | same | bridge |

## JSON and text files

| Store | Kind | Schema type | Validated | Scope | Writers | Readers | Process |
|---|---|---|---|---|---|---|---|
| `<config dir>/prefs.json` (`config.prefsPath`, `src/config/config.ts:129`) | JSON map | `JsonMapStore<string>` `src/state/json-map-store.ts:9` | yes (zod string map); values opaque | machine (seeds the state store `prefs` set once) | `src/state/json-map-store.ts:53`, via `PrefsStore.set` `src/state/prefs-store.ts:68` | `json-map-store.ts:18` | bridge |
| `<stateDir>/reviewed.json` | JSON map | `ReviewedStore` `src/state/reviewed-store.ts:13` | yes (zod string map) | machine | `reviewed-store.ts:27`; caller `src/github-writes/merge-pr.ts:171` | `reviewed-store.ts:17,22`; `merge-pr.ts:127` | bridge |
| `<stateDir>/t3-theme.json` | JSON object | written at `src/host/theme-setup.ts:223`; read by `readSavedTheme` (`src/host/theme-setup.ts:54`) | yes (`SavedThemeSchema`, `src/host/theme-setup.ts:56`) | machine | `theme-setup.ts:223` | `theme-setup.ts:54,208` | bridge |
| `<config dir>/model-select.json` | JSON object | `ModelSelectSchema` `src/config/config.ts:26` | yes (zod, quarantine) | machine (a retired Settings file; the override lives in the pref `settings:model-select`, `MODEL_SELECT_KEY` `src/model-select/store.ts:2`) | none | none | none (no source reads or writes the file) |
| `<config dir>/thread-limits.json` | JSON object | `ThreadLimitsSchema` `src/limits/store.ts:40` | no | machine (a retired Settings file; the limits live in the prefs `settings:thread-limits*`, `limitsFromPrefs` `src/limits/store.ts:58`) | none | none | none (no source reads or writes the file) |
| `<config dir>/local.json` | JSON object | `LocalConfigSchema` `src/config/local-config.ts:24` | yes (zod strict) | machine | `src/config/local-config.ts:39` (views) | `local-config.ts:32` | bridge (also a config source) |
| `<live checkout>/.updater-state.json` | JSON object | `UpdaterState` `src/producer/common/updater-state.ts:26` | no (`JSON.parse` then field checks) | machine | `updater-state.ts:64`; caller `launchd/update.ts:191` | `updater-state.ts:45`; `verify-live.ts:280` | launchd update job writes; `verify-live` reads |
| `<live checkout>/.updater-tick.json` | JSON object | `UpdaterTick` `updater-state.ts:71` | no | machine | `updater-state.ts:78`; `launchd/update.ts:359` | none (only `tests/helpers/updater-tick.ts` reads it) | launchd update job writes; no reader found |
| `<live checkout>/dist/.built-sha` | text | sha line (`launchd/update.ts:84`) | no | machine | `launchd/update.ts:281,329` | `launchd/update.ts:234` | launchd update job |
| `<config dir>/github-user-token.json` | JSON object | `RecordSchema` `src/github-app/user-token-store.ts:10` | yes (`safeParse`) | machine | `user-token-store.ts` (`write`, mode 600) | `user-token-store.ts:23` | bridge, `relay-login` CLI |
| `<config dir>/relay-session` | text | session string (`src/github-app/relay-session.ts:27`) | no | machine | `relay-session.ts:26-29` | `relay-session.ts:57-58` | bridge, `relay-login` CLI |
| `<config dir>/verify-daily/<repo>.json` | JSON object | `VerifyDailyRecordSchema` `src/verify/daily-record.ts:9` | yes (`:34`) | machine | `daily-record.ts:27` | `daily-record.ts:34` | `verify-daily` CLI (launchd) |
| `<config dir>/onboarding.json` | JSON object | `ChoicesSchema` `src/onboard/choices.ts:6` | yes (`:14`) | machine | `onboard/choices.ts:24` | `onboard/choices.ts:14` | `init` CLI, bridge setup routes |
| `<stateDir>/goal-stop-fingerprints/<hash>.txt` | text | fingerprint string (`src/hooks/goal-stop-cap.ts:241-253`) | no | machine | `goal-stop-cap.ts:254` | `goal-stop-cap.ts:247` | hook `goal-stop-cap` (a CLI process per Stop event) |
| `$TMPDIR/docketship-ask-gate/<session>.json` | JSON object | `Record<string, number>` cast (`src/hooks/ask-gate.ts:69`) | no | machine | `src/hooks/ask-gate.ts:128` | `ask-gate.ts:256` | hook `ask-gate` |
| `<sandbox dir>/sandbox.json` and `$TMPDIR/docketship-sandbox-current` | JSON, text | `SandboxState` `src/sandbox/state.ts:9` | no (`JSON.parse(...) as`, `:27`) | machine | `sandbox/state.ts:47` | `sandbox/state.ts:27` | `sandbox`, `drive` CLIs |
| `~/.config/tailnet-serve/state.json` | JSON object | `TailnetState` `launchd/tailnet-serve.ts:20` | no | machine | `launchd/tailnet-serve.ts:68` | `launchd/tailnet-serve.ts:61` | launchd job `tailnet-serve` |
| `~/.claude/conductor-state/t3-health.json` | JSON object | `HealthFile` `launchd/t3-health.ts:67` | no (cast, `:176`) | machine | `launchd/t3-health.ts:182` | `launchd/t3-health.ts:176` | launchd job `t3-health` |
| `~/.claude/conductor-state/host-samples.jsonl` | JSON lines, one per 60 s run, last 24 hours | `HostSample` `launchd/t3-health.ts` | yes (a line that does not parse is dropped, `:249`) | machine | `launchd/t3-health.ts:249` | `launchd/t3-health.ts:249` | launchd job `t3-health` |

## Other stores

| Store | Kind | Schema type | Validated | Scope | Writers | Readers | Process |
|---|---|---|---|---|---|---|---|
| `<CONDUCTOR_STATE_DIR or ~/.claude/conductor-state>/claims/<project>/<id>/owner.json` | directory claims | owner JSON (`tools/conductor/lib/dag/claim.ts:70`) | no | machine | `claim.ts:63,70` | `claim.ts:76` | `tools/conductor` CLIs (deleted in chore/docketship-audit-cleanup) |
| `<...>/ledger.jsonl` | append log | JSON line (`tools/conductor/lib/ledger-writer.ts:38`) | no | machine | `ledger-writer.ts:38` | not searched | `tools/conductor` CLIs (deleted in chore/docketship-audit-cleanup) |
| Browser `localStorage` (`picker.*`, `picker:*` keys) | key-value | per-module constants, e.g. `src/page/ack-store.ts:14`, `new-clicked-store.ts:11`, `view-pref.ts:12,23,24,46`, `theme-pref.ts:20,21,23`, `payload-cache.ts:5`, `project-select.ts:21`, `provider-pref.ts:59,62` | mixed | per browser origin | page code | page code | picker page |
| T3 `statev2.sqlite` (`~/.t3/userdata/statev2.sqlite`, `src/t3/db.ts:19`; `T3_STATE_DB` overrides) | sqlite, owned by T3 | projection tables and the `query*` functions (`src/t3/db.ts`) | no (rows cast) | machine | T3 only (the sandbox serves a fake T3, `src/sandbox/fake-t3.ts`, and writes no sqlite file) | `src/t3/db.ts:24` (read only, via `ports().t3.openDb`), `packages/agent/src/t3-live.ts:3-6`, `src/adapters/t3-sqlite-worker.ts:36`, `src/audit/t3-source.ts`, `src/cli/commands/worktree-cleanup-cli.ts`, `tools/conductor/core/t3db.ts:6,18` (default file `state.sqlite`, not `statev2.sqlite`) | agent, `audit`, `audit-daily`, `threads`, `explain`, `worktree-cleanup`, `tools/conductor` (deleted in chore/docketship-audit-cleanup) |

## Direct access outside the hub

Each line names the process, the store and `file:line` of the access. "HTTP" means the process calls the hub instead.

### State store

| Process | Store | file:line |
|---|---|---|
| `docketship mirror sync <owner/repo>` CLI | Issues and PRs in `hub.sqlite` in the config's state directory (`createHubMirrorStore`, docketship#5592); the meta and change log in the same file (docketship#5591); the command opens no state store | `src/cli/commands.ts:98`, `src/cli/commands/mirror-sync-cli.ts:39,43` |

`hooks/`, `commands/`, `launchd/`, `scripts/` and `tools/` open no state store (`rg -l openStateStore hooks commands launchd scripts tools` returns no match).

### sqlite `picker.db`

| Process | Store | file:line |
|---|---|---|
| `docketship audit <repo>` CLI | `row_log` | `src/audit/ledger-source.ts:14,16`; default path hard-coded at `ledger-source.ts:8`; call at `src/cli/commands/audit-cli.ts:79` |
| `docketship audit-daily` CLI (launchd `audit-daily`) | `launch`, `automation`, `row_log` | `src/audit/threads-report.ts:200,205,206,211`; `src/cli/commands/audit-daily-cli.ts:72,92` |
| `docketship explain <subject>` CLI | `row_log`, `launch`, `automation`, `snapshot` | `src/cli/commands/explain-cli.ts:270,277-284` |
| `docketship row-log audit` CLI | `row_log` | `src/cli/commands/row-log-audit-cli.ts:200,201` |

All four open the file read-only (`{ readOnly: true }`). Before #2368 a bridge process wrote the file while they read it. The default path is `~/.local/state/docketship/picker.db` (`src/audit/ledger-source.ts:8`) and ignores `config.stateDir`.

### JSON, text and lock files

| Process | Store | file:line |
|---|---|---|
| launchd update job (`launchd/update.ts`) | writes `.updater-state.json`, `.updater-tick.json`, `dist/.built-sha` in the live checkout; `verify-live` reads the first | `launchd/update.ts:191,281,329,359`; reader `src/cli/commands/verify-live.ts:280` |
| hook `goal-stop-cap` (`docketship hook goal-stop-cap`) | reads and writes `goal-stop-fingerprints/` under `DEFAULT_STATE_DIR`; posts budget turns to the hub by HTTP | `src/hooks/goal-stop-cap.ts:246,253`; HTTP at `:361` |
| hook `ask-gate` | reads and writes `$TMPDIR/docketship-ask-gate/<session>.json` | `src/hooks/ask-gate.ts:68,90,128` |
| `docketship frame` (launchd `docketship-frame`) | reads the kiosk token file; reads rows, health, activity, supply, tokens, limits and closes from the hub by HTTP (bearer token) | `src/frame/serve.ts:29,310`; HTTP at `:113-114,142-156` |
| `docketship doctor` | rewrites registry `projects.json` | `src/cli/commands/doctor-cli.ts:117` |
| `docketship init` | writes `config.json`, `projects.json`, `onboarding.json` | `src/onboard/steps.ts:87,100,102,133`; `src/onboard/choices.ts:24` |
| `docketship relay-login` | writes `relay-session` and `github-user-token.json` | `src/github-app/relay-session.ts:26-29`; `src/github-app/relay-login.ts:171` |
| `docketship verify-daily` | writes `verify-daily/<repo>.json` | `src/verify/daily-record.ts:27` |
| `docketship sandbox`, `drive` | write a fixture git checkout and a home directory | `src/sandbox/fixtures.ts:94-109`; `src/sandbox/state.ts:47` |
| `docketship policy`, `swarm`, `issue-status`, `body-template`, `threads`, `bind`, `explain`, `audit`, `audit-daily`, `verify-daily` | read `config.json` (and registry, `local.json`, default config in several) without a server | `src/cli/commands/policy-cli.ts:65-69`; `src/cli/commands/swarm-cli.ts:124`; `src/cli/commands/issue-status-cli.ts:202`; `src/cli/commands/body-template-cli.ts:100`; `src/cli/commands/threads-cli.ts:40-44`; `src/cli/commands/bind-cli.ts:31`; `src/cli/commands/explain-cli.ts:196`; `src/cli/commands/audit-cli.ts:41-43`; `src/cli/commands/audit-daily-cli.ts:108-109`; `src/cli/commands/verify-daily-cli.ts:103-104` |
| `docketship mirror` | reads `config.json` | `src/cli/commands/mirror-sync-cli.ts:40` |
| launchd `tailnet-serve`, `t3-health` | own state files | `launchd/tailnet-serve.ts:61,68`; `launchd/t3-health.ts:176,182` |
| `tools/conductor` CLIs | claims directory, `ledger.jsonl`, T3 sqlite (default file `state.sqlite`) | `tools/conductor/lib/dag/claim.ts:63,70`; `tools/conductor/lib/ledger-writer.ts:38`; `tools/conductor/core/t3db.ts:18` (deleted in chore/docketship-audit-cleanup) |
| `scripts/` (`test-durations.ts`, `per-file-coverage.ts`) | write test timing and coverage files | `scripts/test-durations.ts:35`; `scripts/per-file-coverage.ts:491,516,527` |

### T3 sqlite (read only)

| Process | file:line |
|---|---|
| agent | `packages/agent/src/t3-live.ts:3-6`, `src/t3/db.ts:24`, `src/adapters/t3-sqlite-worker.ts:36` |
| `audit`, `audit-daily` | `src/audit/t3-source.ts` |
| `worktree-cleanup` | `src/cli/commands/worktree-cleanup-cli.ts` |
| `tools/conductor` | `tools/conductor/core/t3db.ts:6` (deleted in chore/docketship-audit-cleanup) |

## Config sources

Count: 13 files and 31 environment variables, 44 sources in all (listed below). `ports().env` is the Env port (`src/adapters/node.ts`); `src/` reads the process environment only through it (`scripts/lint-io.ts:159` fails a direct `process.env` read under `src/` outside `src/adapters/`). `launchd/` and `scripts/` read `process.env` directly.

### Files

| File | Read at (file:line) | Notes |
|---|---|---|
| `~/.config/docketship/config.json` | `src/config/config.ts:174` via `src/cli/args.ts:26,29`; also `src/cli/commands/body-template-cli.ts:100`, `src/cli/commands/explain-cli.ts:292` | `ConfigSchema`, zod |
| `~/.config/docketship/local.json` | `src/config/local-config.ts:32,49`; `src/view-routes.ts:30,44,68,85`; `src/config/model-policy.ts:27` | strict zod |
| Registry `projects.json` (`config.registryPath`, default `~/Sites/system/master/projects.json`, `src/config/config.ts:133`) | `src/config/registry.ts:62`; callers in `packages/hub/src/serve-live.ts:159`, `src/cli/commands/audit-cli.ts:43`, `src/cli/commands/doctor-cli.ts:70`, `src/cli/commands/policy-cli.ts:69`, `src/cli/commands/threads-cli.ts:44`, `src/cli/commands/verify-daily-cli.ts:104`, `src/cli/commands/audit-daily-cli.ts:109` | no schema |
| Workspace default config (`config.defaultConfigPath`) | `src/policy/default-config.ts:30`; callers `packages/hub/src/serve-live.ts:158`, `src/view-routes.ts:31,63,88`, `src/policy/viewer.ts:45,84`, `src/cli/commands/policy-cli.ts:66`, `src/cli/commands/threads-cli.ts:41`, `src/cli/commands/audit-cli.ts:42` | zod |
| `~/.config/docketship/env` | `src/config/env-file.ts:17,36`; callers `packages/hub/src/serve-live.ts:330`, `packages/agent/src/cli-main.ts:26`, `src/cli/commands/swarm-cli.ts:120` | `KEY=VALUE` regex parse |
| `~/.config/docketship/frame-token` | `src/frame/serve.ts:29,310` | |
| `~/.config/docketship/github-app.pem` (`config.githubApp.privateKeyPath`) | `src/config/config.ts:155`; `src/adapters/github-app-register.ts:160,185-187` (`docketship github-app register`) | |
| `~/.t3/userdata/server-runtime.json` | `src/t3/runtime-url.ts:7` | T3's file |
| `~/.config/opencode/*.json` | `src/model-select/openrouter-key.ts:49` | OpenCode's file |
| `~/.config/tailnet-serve/config.json` | `launchd/tailnet-serve.ts:37,45` | |
| `~/.config/t3-health/config.json` | `launchd/t3-health.ts:91,170` | |

Files in "JSON and text files" above that the hub treats as settings (`prefs.json`, `model-select.json`, `thread-limits.json`, `onboarding.json`) are state, not config sources, and are not repeated here.

### Environment variables

| Variable | Read at (file:line) |
|---|---|
| `DOCKETSHIP_STATE_URL` | `packages/hub/src/serve-live.ts:448`; `src/cli/commands/mirror-sync-cli.ts:41`; name constant `src/ports/state-store.ts:7` |
| `DOCKETSHIP_TOKEN` | `packages/agent/src/t3-live.ts:35`; `src/onboard/context.ts:54` |
| `DOCKETSHIP_GH_BIN` | `src/hooks/goal-stop-cap.ts:186,228` |
| `DOCKETSHIP_CHECKOUTS` | `src/onboard/context.ts:15` |
| `DOCKETSHIP_RELAY_URL`, `DOCKETSHIP_RELAY_CLIENT_ID` | `src/onboard/steps.ts:89-90` |
| `DOCKETSHIP_SANDBOX_DIR` | `src/sandbox/state.ts:54` |
| `DOCKETSHIP_BODY_TEMPLATE`, `_BODY_EDIT`, `_EPIC_VERIFY`, `_GH_GET`, `_GH_TOKEN_COMMAND`, `_SANDBOX_UP`, `_ISSUE_STATUS`, `_POLICY`, `_RAPTOR`, `_STORY_FILE`, `_STORY_RELATED`, `_VERIFY_LIVE` | `src/templates/templates.ts:44-112` |
| `T3_STATE_DB` | `src/t3/db.ts:19`; `tools/conductor/core/t3db.ts:18` (deleted in chore/docketship-audit-cleanup) |
| `T3_APP_NAME` | `src/t3/open-thread.ts:5` |
| `T3_DEVTOOLS_PORT` | `packages/agent/src/machine-live.ts:29` |
| `T3_REQUEST_TIMEOUT_MS` | `src/t3/client.ts:131` |
| `CONDUCTOR_TRANSCRIPT_ROOTS` | `src/producer/threads/transcripts.ts:18` |
| `CONDUCTOR_STATE_DIR` | `tools/conductor/lib/ledger-writer.ts:17`; `tools/conductor/lib/dag/claim.ts:21` (deleted in chore/docketship-audit-cleanup) |
| `OPENROUTER_API_KEY` | `src/model-select/openrouter-key.ts:44` |
| `PICKER_BUILD_CMD`, `PICKER_INSTALL_CMD`, `PICKER_LOAD_CHECK_CMD`, `PICKER_QUIET_MS`, `PICKER_MAX_WAIT_MS`, `PICKER_RESTART_CMD` | `launchd/update.ts:57-69,146,217-222` |
| `DOCKETSHIP_TEST_CACHE`, `CI` | `scripts/select-tests.ts:96,110,126` |
| Variables named by config: `environments[].tokenEnv`, `t3Connect.accessTokenEnv`, `t3Connect.dpopKeyEnv` | `src/cli/commands/swarm-cli.ts:120` |

The variable count of 35 counts each name in the rows above individually (the template row is 7, the `PICKER_*` row is 6, the relay row is 2, `DOCKETSHIP_TEST_CACHE` and `CI` are 2). The four variables named by config are data, not fixed names, and are not counted. Build-time defines `PICKER_BUILD_ID__` and `PICKER_VERSION__` (`src/build-id.ts:4,21`) are not counted. The scan behind the list (`rg` for `readEnv(..., 'X')`, `DOCKETSHIP_*`, `T3_*`, `PICKER_*`, `CONDUCTOR_*`) can miss a variable read through a computed name.
