# Lean-down: unused code, ranked deletion candidates, legacy families

Counted 2026-11-04 on branch `story/architecture-review` (worktree `t3-5a9d7066`). Every count carries its command. No source or test file was changed.

Status, 2026-11-10. Paths that no longer exist carry `(deleted in #N)` on the same line. #2368 (PR #2850) deleted the bridge server, `src/sync/`, `src/app/`, `src/shell/` and `src/server/`; #2013 and #1828 deleted the code of the rows below that carry a `done` status.

## Knip

Knip 6.44.1 (`pnpm exec knip --version`). Config: `knip.json` (entries: relay, `tools/conductor` CLIs, frame page, `launchd/*.ts`, `scripts/*.ts`, test-cache helpers; project: `src`, `relay/src`, `tools`, `launchd`, `scripts`, `tests`). (deleted in chore/docketship-audit-cleanup)

| Run | Command | Exit | Unused files | Unused exports | Unused types | Unused dependencies |
|---|---|---:|---:|---:|---:|---:|
| Default, JSON | `pnpm exec knip --reporter json > /tmp/arch-review-knip.json 2>/tmp/arch-review-knip.err` | 0 | 0 | 0 | 0 | 0 |
| Default, text | `pnpm exec knip > /tmp/arch-review-knip.txt` | 0 | 0 | 0 | 0 | 0 |
| Production, all rules | `pnpm exec knip --production --reporter json > /tmp/arch-review-knip-prod.json` | 1 | 0 | 0 | 0 | 9 |
| Production, files/exports/types | `pnpm exec knip --production --include files,exports,types --reporter json` | 0 | 0 | 0 | 0 | n/a |

Default output is `{"issues":[]}` (14 bytes) and the text report is empty. The only stderr line is a configuration hint: `jq knip.json Remove from ignoreBinaries`.

The production run lists 8 dependencies as unused: `@base-ui/react`, `@hono/node-server`, `@sentry/react`, `effect`, `hono`, `playwright-core`, `yaml`, `zod` (`package.json:70-78`). All 8 are false positives from the configuration. `hono` is imported by 16 `src/` files, `zod` by 72, `yaml` by 3 and `effect` by 1 (`grep -rlE "from '<name>(/[^']*)?'" src | wc -l`). Production mode has no entry for the `src/` bundle that `tsup.config.ts:14` builds from `src/cli.ts`, so it cannot see the imports.

Gap between knip and the module docs: knip reports 0 unused exports, while `docs/architecture/modules/page.md` lists 61 exports in `src/page/` with no importer outside their own file (29 with no importer at all, 32 whose only importer is a test), found with `rg -w <name> src tests`. For example `StoryGraph` (`src/page/dag.ts:402`) is used only at `src/page/dag.ts:416`. The cause of the gap was not isolated; `ignoreExportsUsedInFile` is `false` in the debug output (`pnpm exec knip --production --include exports,types,files --debug`, line 192 of `/tmp/arch-review-knip-debug.txt`). Until the cause is found, the rankings below rely on `rg` evidence, and knip output carries no weight for this review. (deleted in the v2 cutover)

Unused files: none reported, so the full unused-file list is empty.

## Module docs read

All 17 module docs exist and each has a `## Lean-down` section: `app`, `config`, `core`, `frame`, `github-app`, `github-mirror`, `hooks`, `launch`, `page`, `producer`, `relay`, `server`, `shell`, `state`, `sync`, `t3`, `templates` (`/usr/bin/grep -n '^## Lean-down' docs/architecture/modules/*.md`). The `app`, `server`, `shell` and `sync` module docs were deleted in #2368. None was absent. The template `_template.md` is excluded. Src directories with no module doc (`adapters`, `ports`, `model-select`, `audit`, `limits`, `verify`, `sandbox`, `raptor`, `policy`, `tokens`, `util`, `activity`, `cli`, `onboard`, `options`) contribute no candidates.

## Ranked deletion candidates

Ranked by estimated source lines removed, with risk as the tiebreaker (low before medium before high). "Verified" means the search ran this session: `rg -lw <name> src` and `rg -lw <name> tests` for names; `wc -l` for sizes. Other lines are estimates from the line ranges the module docs cite, and each module doc's own search carries the rest of the evidence. Estimates count source lines only; the tests that go with each are in `tests.md`.

| # | Candidate | Module | Evidence | Est. source lines | Risk | Status |
|---:|---|---|---|---:|---|---|
| 1 | App-key installation broker `createTokenBroker` and `jwt.ts` | github-app | `src/github-app/token-broker.ts` (378 lines) plus `jwt.ts` (16). `startGithubAppBroker` returns `null` when `config.githubApp` is unset (`setup.ts:37`). Not verified whether Macbook or Studio set it. | 394 | High | open |
| 2 | `src/producer/common/snooze.ts` and `epic-state.ts` (deleted in #1828) | producer | Verified: `parseSnooze` appears in `src/producer/common/snooze.ts` only; `epicState` appears in its own file and `option-status.ts` (a comment). Tests: `tests/unit/producer/common/snooze.test.ts` (deleted in #1828) (77), `epic-state.test.ts` (100). `tools/conductor/core/snooze.ts` (124) is a separate copy. | 176 | Low | done (#1828) |
| 3 | Work-graph thread plumbing (`addThread`, `ThreadNode`, `threads`, `resolveRepo`) and `prSnapshotsFromWorkGraph` (`packages/hub/src/github-read/github-source.ts:296-427`) | producer, shell | `buildWorkGraph` has one production caller, `packages/hub/src/github-read/github-source.ts:431`, passing `[]`. `PrSnapshot.closes` blocks full removal; `reviewedSha` at `:376` is always overwritten at `:648`. `build.ts` is 162 lines, `schema.ts` 111. | 80 | Medium | partly done (#2013): the thread plumbing is gone. `prSnapshotsFromWorkGraph` stays because `packages/hub/src/github-read/github-source.ts:524` calls it |
| 4 | Dead helpers in `src/producer/` | producer | Verified single-file hits for `fetchAllRepoWork` and `reposFromRegistry` (`fetch.ts:430-453`, 24 lines), `issueDraftingText` (`issue-body.ts:223-238`, 16), `resolveWatchedBranchFast` (`git-refs.ts:127`, about 10) and `projectsWithVision` (`push.ts:20`, about 12). Each has one test file. | 62 | Low | done (#1828) |
| 5 | Router `backfill`, `bootstrapIfEmpty`, `needsBackfill`; `webhookState` `repository` case | github-mirror | `src/github-mirror/router.ts:28-74` (about 39 lines) plus `webhook.ts:36-40` (5). `/usr/bin/grep -n backfill src/server/wire-stores.ts` prints nothing. `mirror-sync-cli.ts` uses `createBackfiller`, and `packages/hub/src/github-read/gh-reader/ingest.ts` (deleted in #2917) read `needsBackfill`. | 44 | Medium | partly done (#2013): the router `backfill` option and `bootstrapIfEmpty` are gone. `needsBackfill` stays as a field of the issue reduction (`router.ts:31`). The `webhookState` `repository` case stays because `relay/src/index.ts:116` passes every delivery event through `webhookState` |
| 6 | Page client duplicates: six `call()` copies, `loadPrefs`/`savePref`/`viewer` in `settings-api.ts:33-35`, `saveThemePref` (`theme-pref.ts:67`), second `ProjectSummary` | page | `api.ts:150-151` and `views-api.ts:47` hold live twins; `settings-auto-match-card.tsx:11,15` calls the settings copy. | 40 | Low | open |
| 7 | State tables `snooze_import` and `seen`; `importSeenFromDb` | state | `storage.ts:75` matches `snooze_import`; `reqts/state-table.md:87` says no importer remains. The `seen` import is blocked until every host runs `seen:imported:<host>`. | 40 | Medium | open |
| 8 | Core duplicates: `LAUNCH_OPS`, `SECTIONS`, local `deferredEnd`, inline `endOfDay`, second `hasApprovalLabel` copy | core | Verified: `LAUNCH_OPS` appears in `src/core/action-spec.ts` only; `SECTIONS` in `src/core/model.ts` only. Tests reference `LAUNCH_OPS` (3 files) and `SECTIONS` (2 files). | 30 | Low | partly done (#2013). No `hasApprovalLabel` exists in `src/`; the two approval-label checks (`src/core/facts.ts:114`, `:326`) differ in how they treat `needs-decision`, so they stay separate |
| 9 | Wake template resend of `{{workRules}}`/`{{contract}}`; `ending.ts` nudges C2/C3 | templates | `wake.md:3,5`; `_contract.md:18-29`. Brief goldens (`tests/fixtures/brief/golden/*.txt`, 19 files) change with it. | 30 | Medium | open |
| 10 | T3 client leftovers: `ShellSchema` merge, 3 empty `t3/wake.js` imports, `deleteThread`, `scheduledTasks.list`/`delete` RPC (`rpc.ts:143-154`), `createProjectionFixtureTables` move | t3 | `/usr/bin/grep -rn '\.deleteThread('` hits only `tests/contract/` and `tests/helpers/model-table-run.ts:76`. Empty imports at `src/server/wire-launch.ts:102` (deleted in #2368), `wire-github.ts:93`, `wire-stores.ts:95`. The `scheduledTasks` rows are not verified against the current T3 build. | 25 | Medium | partly done (#2013). The `scheduledTasks` RPC stays because `packages/hub/src/automation/perform.ts:224-229` calls `listScheduledTasks` and `deleteScheduledTask`. `deleteThread` stays because the `tests/contract/` cleanup calls it |
| 11 | Frame `POST /autostart` route and token check | frame | `serve.ts:207-229`. No in-repo caller; `reqts/frame-dashboard-v2.md:88` specifies the buttons that would call it. | 23 | Medium | open |
| 12 | Duplicate Node discovery in the two hook shims | hooks | `hooks/ask-gate.sh` and `hooks/goal-stop-cap.sh` each held the same 11 lines of Node discovery. | 20 | Low | done (#2013): both hook shims source `hooks/find-node.sh` |
| 13 | `Classified.lane` and the lane grouping, plus the `storyState` call | producer | `src/producer/issue-graph/classify.ts:275,259-272`; `core/facts.ts` decides deferred and blocked again. | 20 | Medium | open |
| 14 | Relay `sessions.refresh_token`, `HAS_*`/`ADD_*` column migrations, `visibleRepos` | relay | `relay/src/index.ts:162` writes `null`; `relay/src/schema.ts:17-29`; the repo filter is `visibleRepos` at `relay/src/index.ts:269`. Needs a Durable Object migration and a check of the deployed table. | 20 | High | open |
| 15 | App duplicate handlers `/`, `/settings`, `/setup`, orphan comments | app | `src/app/page-routes.ts:39-62` (deleted in #2368; 24 lines, differ in two arguments); `packages/hub/src/app-helpers.ts:33,56-58`. | 18 | Low | done (#2013) |
| 16 | `src/launch/launch-environment.ts` fold, `src/launch/config-block.ts` (both deleted in #2013) vs `src/core/config-block.ts` merge | launch | 8, 55 and 28 lines (`wc -l`). Verified `environmentIdOfArgs` has 3 importers (`src/app/core.ts`, `src/server/wire-automation.ts` (deleted in #2368), its own file). | 15 | Low | done (#2013) |
| 17 | GitHub-app `renew` fallback paths | github-app | `relay-source.ts:266-268`, `:286-289`. Tests call `createRelaySource` without `renew`. | 7 | Medium | done (#2013) |
| 18 | Config: duplicate path literals, `readEnvFile` made private | config | `src/config/config.ts:155,166` vs `src/adapters/github-app-register.ts:96,160`; `src/config/env-file.ts:17`. | 6 | Low | partly done (#2013): `readEnvFile` is private. The path literals in `src/adapters/github-app-register.ts:159-161` stay duplicated (#3663 moved the file under `src/`, so the import is now possible) |
| 19 | Server: duplicate loopback hostname set, literal at `wire-launch.ts:189` | server | `src/host/loopback-guard.ts:3` and `src/host/tailnet-access.ts:30` hold the same three names. | 5 | Low | done (#2013) |
| 20 | 61 `export` keywords in `src/page/` (29 types with no importer, 32 test-only) | page | `page.md` tables. A keyword drop removes no lines. | 0 | Low | open |
| 21 | Module moves with no line change: `src/sync/synced-t3-source.ts` (deleted in #2368; 289 lines) to `src/t3/`, `src/launch/autostart.ts` (546) to a new automation directory, rename `GithubMirror` in `sync` | sync, launch | One caller each per the module docs. | 0 | Low | partly done (#2368): `src/sync/` is deleted, so the `synced-t3-source.ts` move and the `GithubMirror` rename are moot. The `autostart.ts` move is open: `src/launch/autostart.ts` exists and no automation directory exists under `src/` |

Sum of the estimates in rows 1 to 19: 1,055 source lines. Without the unverified broker (row 1): 661. Rows 2, 4 and 8 are the verified, low-risk set: 176 + 62 + 30 = 268 source lines. Their tests: whole-file deletes of `tests/unit/producer/common/snooze.test.ts` and `epic-state.test.ts` (deleted in #1828; 177 lines), and partial edits to `fetch.test.ts`, `git-refs.git.test.ts`, `push.test.ts`, `issue-body.test.ts`, `action-spec.test.ts` and the two tests that import `SECTIONS`. The sum is an estimate from the cited line ranges, not a diff.

## Legacy families

Case-insensitive `/usr/bin/grep -rIiEc '<pattern>' <dir>`, summed over files with at least one match. "Lines" counts matching lines.

| Family | Pattern | `src/` | `tests/` | `launchd/` | `reqts/` | Top files |
|---|---|---|---|---|---|---|
| ladder | `ladder` | 43 files, 143 lines | 45 files, 197 lines | 0 | 16 files, 42 lines | `src/server/wire-automation.ts` (deleted in #2368; 11), `tests/integration/auto-model-select.test.ts` (deleted in #2477; 32), `tests/unit/producer/issue-graph/classify.test.ts` (20), `tests/unit/shell/ladder-ids.test.ts` (13); `tools/conductor/core/ladder.ts` (16) |
| PICKOWN | `PICKOWN` | 8 files, 10 lines | 3 files, 4 lines | 0 | 1 file, 1 line | `src/config/config.ts` (3), `src/server/wire-launch.ts` (deleted in #2368; 1), `src/producer/runtime/storage.ts` (1), `tests/unit/producer/issue-graph/ladder-id.test.ts` (2) |
| claude-conductor / conductor | `claude-conductor\|conductor` | 42 files, 62 lines | 59 files, 190 lines | 19 files, 49 lines | 20 files, 43 lines | `tests/integration/hooks-install.test.ts` (20 lines in its predecessor, renamed in #3306), `tests/unit/producer/picker/review-actions.test.ts` (17), `tests/unit/producer/picker/issue-marker.test.ts` (17), `tests/fixtures/producer/issue-graph/docketship.page.json` (8), `src/page/layout-css.ts` (3) |
| snooze | `snooze` | 32 files, 363 lines | 70 files, 536 lines | 0 | 16 files, 69 lines | `src/launch/shared-ledger.ts` (43), `src/page/use-picker-page.ts` (32), `src/page/row-actions.tsx` (19), `tests/integration/options-api.test.ts` (deleted in #2368; 60), `tests/unit/core/present.test.ts` (43), `tests/unit/producer/common/snooze.test.ts` (deleted in #1828; 38), `tests/unit/page-row-snooze.test.tsx` (34) |
| picker-protocol | `picker-protocol\|picker_protocol\|pickerProtocol` | 2 files, 2 lines | 1 file, 1 line | 0 | 0 | `src/t3/rpc.ts:15`, `src/t3/client.ts:95`, `tests/contract/t3.contract.test.ts:21`; each names "claude-conductor (retired) picker-protocol-2.md" |
| shadow run | `shadow[ -]run\|shadowRun\|shadow_run` | 2 files, 2 lines | 0 | 0 | 2 files, 3 lines | `packages/hub/src/github-read/github-source.ts:2`, `src/core/model.ts:329` (comments); `reqts/row-lifecycle.md:457`, `reqts/state-and-queue-architecture.md:111,167` |

Further counts for the conductor family: the literal string `claude-conductor` appears in 29 `src/` files (37 lines) and in 55 files (111 lines) across `src/`, `tests/` and `launchd/` (`/usr/bin/grep -rIc 'claude-conductor' src tests launchd`). `tools/conductor` is live code in this repo: 41 files under `tools/` and 3,539 lines of `.ts` (`find tools -name '*.ts' | xargs cat | wc -l`), and `knip.json` lists three `tools/conductor` CLIs as entries. A grep for the retired checkout therefore needs to separate `tools/conductor` (kept) from `claude-conductor` references (a retired checkout, per MEMORY.md). (deleted in chore/docketship-audit-cleanup)

Observations from the counts:

- The snooze feature is live in the page (`src/page/row-actions.tsx`, `use-picker-page.ts`) and the ledger (`src/launch/shared-ledger.ts`). Commit `4e7740e7` (#1552) removed `config.snoozePath`; the remaining 363 `src/` lines are not dead as a family. The dead part was `src/producer/common/snooze.ts` (deleted in #1828; row 2).
- The `picker-protocol` and `shadow run` matches are 8 comment lines. Rewriting those 8 lines removes the references to a retired document and a finished migration step with no behavior change.
- `reqts/delete-ladder-readers.md` exists. Whether the ladder migration is complete was not checked in this pass.
- `PICKOWN` appears in 8 `src/` files; `src/config/config.ts` has 3 matches. Its meaning was not read; the count shows the surface only.
