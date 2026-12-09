# Tests: 564 files, 92,405 lines, 264 unit files that drive internals

Measured: 2026-11-11 at `2ea87c766`: the file, line and `it(`/`test(` totals, by `node --experimental-strip-types scripts/measure-architecture.ts tests`. It prints 789 files, 118,222 lines and 8,789 cases: `tests/unit` 501 files, 73,332 lines, 6,181 cases; `tests/integration` 284 files, 44,566 lines, 2,595 cases; `tests/contract` 4 files, 324 lines, 13 cases. Run with `--root <checkout>` at `4e7740e7`, the same command prints the 564 files, 92,405 lines and 6,704 cases below. The title, the scope line, the module-group table and every count under "Boundary versus internal" stay the 2026-11-04 snapshot. With `--root <checkout>` at `4e7740e7`, `node --experimental-strip-types scripts/measure-architecture.ts groups` prints the module-group table and `... classes` prints the class and boundary tables below, row for row.

Scope at 2026-11-04: `tests/unit` (370 test files, 58,694 lines), `tests/integration` (190 files, 33,447 lines), `tests/contract` (4 files, 264 lines). Counted on branch `story/architecture-review`. `scripts/measure-architecture.ts` (commands `groups`, `classes` and `largest`) carries the rules listed under "Heuristic".

This file records the 2026-11-04 count. Later PRs deleted some of the files it names: #2368 (PR #2850) deleted both bridges and their tests, #2477 and #2304 deleted or replaced bridge-era integration tests, #2267 moved the page sort tests, #1828 deleted the snooze and epic-state producer files, and #3047 (PR #3110) deleted twelve unit test files: `bridge-lock`, `default-theme`, `dwell`, `environment-balance`, `producer/runtime/row-log-migration`, `producer/work-graph/glob`, `registry-rename`, `repo-file-reader`, `repo-of-option`, `runtime-files`, `shell/dirty-set` and `stop-thread`. The 564, 370 and 92,405 totals in the title and the 2026-11-04 tables still include them. Each such path carries `(deleted in #N)`. The module-group table and the boundary-versus-internal counts below were not re-measured; the totals in the `Measured:` line were.

The task brief said 334 unit files and about 51k lines. The count here is 370 files and 58,694 lines. Commands: `find tests/unit -type f \( -name '*.test.ts' -o -name '*.test.tsx' \) | wc -l` (370) and `... -print0 | xargs -0 cat | wc -l` (58,694). One `.ts` helper file (`tests/unit/producer/threads/t3-fixture.ts`) is excluded. The suite holds 6,704 `it(`/`test(` lines (`rg -c '^\s*(it|test)(\.each)?\(' tests/unit tests/integration tests/contract`, summed).

## Inventory by module group

Module groups come from the `Paths:` line of each `docs/architecture/modules/*.md` (17 module docs, all present). A test file belongs to the group that holds most of the `src/`, `relay/`, `scripts/` and `launchd/` files it imports. Src directories with no module doc (`adapters`, `ports`, `model-select`, `audit`, `limits`, `verify`, `sandbox`, `raptor`, `policy`, `tokens`, `util`, `activity`, `cli`, `onboard`, `options`) appear as `other:<dir>`; `src/*.ts` files outside every module doc appear as `other:src-root-files`. A tie between groups goes to the group the test imports first. `docs/architecture/modules/` held no module doc at `4e7740e7`, so the script carries the `Paths:` lines of the 17 module docs the 2026-11-04 run used (`MODULE_GROUPS`, from `da1a9cbdd`). Command: `node --experimental-strip-types scripts/measure-architecture.ts groups --root <checkout>` (the checkout at `4e7740e7` for the 2026-11-04 rows).

| Module group | Unit files | Unit lines | Integration files | Integration lines | Contract files | Unit lines per integration line | Unit files classed internal |
|---|---:|---:|---:|---:|---:|---:|---:|
| core | 49 | 12,042 | 11 | 1,907 | 0 | 6.31 | 46 |
| producer | 53 | 8,634 | 13 | 3,081 | 0 | 2.80 | 37 |
| other:src-root-files | 28 | 3,443 | 21 | 4,361 | 0 | 0.79 | 14 |
| page | 46 | 7,171 | 1 | 360 | 0 | 19.92 | 38 |
| launch | 13 | 3,042 | 17 | 4,251 | 2 | 0.72 | 10 |
| app | 0 | 0 | 38 | 6,304 | 0 | 0.00 | 0 |
| shell | 19 | 3,831 | 11 | 1,763 | 0 | 2.17 | 12 |
| t3 | 18 | 2,355 | 11 | 2,392 | 2 | 0.98 | 15 |
| repo meta (installers, CI, manifests; no src import) | 26 | 2,236 | 22 | 1,745 | 0 | 1.28 | 0 |
| state | 17 | 2,360 | 6 | 850 | 0 | 2.78 | 16 |
| templates | 10 | 1,652 | 2 | 589 | 0 | 2.80 | 7 |
| config | 10 | 868 | 10 | 1,322 | 0 | 0.66 | 8 |
| other:model-select | 12 | 1,287 | 2 | 574 | 0 | 2.24 | 11 |
| github-app | 7 | 1,621 | 1 | 205 | 0 | 7.91 | 2 |
| github-mirror | 10 | 1,413 | 0 | 0 | 0 | no integration file | 10 |
| other:scripts-launchd | 6 | 1,233 | 1 | 148 | 0 | 8.33 | 2 |
| other:ports | 7 | 591 | 4 | 563 | 0 | 1.05 | 3 |
| other:adapters | 3 | 957 | 0 | 0 | 0 | no integration file | 3 |
| hooks | 2 | 737 | 1 | 199 | 0 | 3.70 | 1 |
| frame | 4 | 809 | 2 | 124 | 0 | 6.52 | 4 |
| other:audit | 3 | 529 | 4 | 344 | 0 | 1.54 | 2 |
| relay | 0 | 0 | 1 | 771 | 0 | 0.00 | 0 |
| other:limits | 3 | 318 | 1 | 415 | 0 | 0.77 | 3 |
| other:sandbox | 5 | 638 | 0 | 0 | 0 | no integration file | 3 |
| server | 3 | 194 | 5 | 355 | 0 | 0.55 | 3 |
| other:onboard | 0 | 0 | 2 | 512 | 0 | 0.00 | 0 |
| other:verify | 4 | 305 | 1 | 80 | 0 | 3.81 | 4 |
| other:policy | 3 | 106 | 1 | 126 | 0 | 0.84 | 2 |
| other:raptor | 2 | 71 | 1 | 106 | 0 | 0.67 | 2 |
| other:util | 2 | 105 | 0 | 0 | 0 | no integration file | 2 |
| other:tokens | 2 | 93 | 0 | 0 | 0 | no integration file | 2 |
| other:cli | 1 | 20 | 0 | 0 | 0 | no integration file | 0 |
| other:activity | 1 | 17 | 0 | 0 | 0 | no integration file | 1 |
| other:options | 1 | 16 | 0 | 0 | 0 | no integration file | 1 |
| **Total** | 370 | 58,694 | 190 | 33,447 | 4 | 1.75 | 264 |

Reading the table: `page` has 46 unit files and 1 integration file, and `github-mirror` has 10 unit files and none. `core` carries 6.31 unit lines per integration line. The dominant-import rule misfiles some tests (for example `tests/unit/shell/runtime-wake.test.ts` (deleted in #4459) lands in `core`), so a per-group number is accurate to a few files, and the totals are exact.

## Boundary versus internal

### Heuristic

The classifier checks each test file in this order and stops at the first match.

| Order | Class | Rule (regex or import test on the file text) |
|---:|---|---|
| 1 | boundary-contract | file lives in `tests/contract/` |
| 2 | boundary-http | matches `app.request(`, `supertest`, `createApp(`, `.fetch(new Request`, `startServer(`, `serve(`, or `fetch(` on a URL variable |
| 3 | boundary-cli | imports `src/cli.ts`, `src/cli/*`, or any `src/*-cli.ts`; or matches `exitCode`, `runCli(`, `spawnSync(`, `execFile` |
| 4 | boundary-port-fake | imports `tests/helpers/fakes/*` or `tests/helpers/fake-*`; or constructs `new Fake...` or `fake...()` |
| 5 | internal | imports at least one `src/` file and matches none of the above |
| 6 | no-src | imports no `src/`, `relay/`, `scripts/` or `launchd/` file (CI, manifest and installer checks) |

Limits of the rule: a unit test that builds an object through a `fake...()` helper and asserts a private function's return still counts as boundary-port-fake. The 54 unit files in that class (13,404 lines) therefore overstate the boundary share. A jsdom component test that renders a page component counts as internal, because it drives no HTTP route, CLI or port; the 37 `.test.tsx` unit files are all internal or port-fake by this rule.

| Class | Unit files | Unit lines | Integration files | Integration lines | Contract files |
|---|---:|---:|---:|---:|---:|
| boundary-http | 5 | 672 | 104 | 21,677 | 0 |
| boundary-cli | 28 | 4,432 | 31 | 3,869 | 0 |
| boundary-port-fake | 54 | 13,404 | 28 | 4,314 | 0 |
| boundary-contract | 0 | 0 | 0 | 0 | 4 |
| internal | 264 | 38,897 | 23 | 3,403 | 0 |
| no-src | 19 | 1,289 | 4 | 184 | 0 |
| **Total** | 370 | 58,694 | 190 | 33,447 | 4 |

Command: `node --experimental-strip-types scripts/measure-architecture.ts classes --root <checkout>` (the checkout at `4e7740e7` for the 2026-11-04 rows); it prints this table and the measure table below it. The 4 contract files (264 lines) are the `boundary-contract` row.

| Measure | Files | Lines |
|---|---:|---:|
| Boundary (http, cli, port-fake, contract) | 254 | 48,632 (includes the 264 contract lines) |
| Internal | 287 (264 unit, 23 integration) | 42,300 |
| No src import | 23 | 1,473 |

The 264 internal unit files hold 38,897 lines, 66% of all unit lines. Only 5 unit files and 104 integration files drive an HTTP route by the `app.request`/`createApp` rule. The 23 integration files classed internal are candidates to move up a level or fold, but none is a prune target before the unit files.

### The 30 largest internal files

Sorted by lines across unit and integration. "Subject" is the `src/` file with the same stem as the test; "none" means no same-stem file exists. Duration comes from `tests/test-durations.json`. Command: `node --experimental-strip-types scripts/measure-architecture.ts largest --root <checkout>` (the checkout at `4e7740e7` for the 2026-11-04 rows); it prints this table and the closing line below it. "Call-count assertions" counts the lines that match the call-count regex of the Smells table. At `4e7740e7` the command prints every File, Lines, Dominant src module, Call-count and Duration cell of these 30 rows as shown. Its Subject cells differ from this page in two ways. The page names later paths (`packages/...`) and later deletions (`(deleted in #2368)`), where the command prints the paths of that checkout (`src/shell/t3-source.ts`, for instance). Row 21 also names `launchd/update.ts`, a hand-matched subject; the command's same-stem rule prints `none` there.

| # | File | Lines | Dominant src module | Subject (same-stem src file) | Call-count assertions | Duration ms |
|---:|---|---:|---|---|---:|---:|
| 1 | `tests/unit/core/automation.test.ts` | 1459 | core | `src/core/automation.ts` | 0 | 33 |
| 2 | `tests/unit/core/work.test.ts` | 1051 | core | `src/core/work.ts` | 0 | 106 |
| 3 | `tests/unit/shell/t3-source.test.ts` | 902 | other:adapters | `packages/agent/src/source/t3-source.ts` | 3 | 315 |
| 4 | `tests/unit/page-keyboard-and-pickers.test.tsx` | 850 | page | none | 1 | 14053 | (deleted in the v2 cutover)
| 5 | `tests/unit/core/present.test.ts` | 782 | core | `src/core/present.ts` | 0 | 271 |
| 6 | `tests/integration/relay.test.ts` | 771 | relay | none | 0 | 4111 |
| 7 | `tests/unit/shell/github-source.test.ts` | 757 | producer | `packages/hub/src/github-read/github-source.ts` | 0 | 37 |
| 8 | `tests/unit/settings-page.test.tsx` | 737 | page | `src/page/settings-page.tsx` | 11 | 6293 | (deleted in the v2 cutover)
| 9 | `tests/unit/frame-page.test.tsx` | 686 | frame | none | 0 | not recorded |
| 10 | `tests/unit/core/facts.test.ts` | 643 | core | `src/core/facts.ts` | 0 | 28 |
| 11 | `tests/unit/core/derive.test.ts` | 617 | core | `src/core/derive.ts` | 0 | 75 |
| 12 | `tests/unit/shell/runtime-wake.test.ts` (deleted in #4459) | 605 | core | none | 14 | not recorded |
| 13 | `tests/unit/brief-templates.test.ts` | 569 | templates | none | 0 | 60 |
| 14 | `tests/unit/sync/synced-github-reader.test.ts` (deleted in #2368) | 550 | producer | `src/sync/synced-github-reader.ts` (deleted in #2368) | 0 | not recorded |
| 15 | `tests/unit/page-dependency-and-live-reload.test.tsx` | 539 | core | none | 9 | 6224 | (deleted in the v2 cutover)
| 16 | `tests/unit/shell/row-log.test.ts` | 520 | shell | `packages/hub/src/rows/row-log.ts` | 8 | 699 |
| 17 | `tests/unit/page-rows.test.tsx` | 490 | shell | `packages/hub/src/rows/page-rows.ts` | 1 | 7841 | (deleted in the v2 cutover)
| 18 | `tests/unit/t3-remote-threads.test.ts` (deleted in chore/docketship-audit-cleanup) | 469 | t3 | none | 7 | 65 |
| 19 | `tests/unit/page-rows-model.test.ts` | 463 | core | none | 0 | 127 |
| 20 | `tests/unit/launcher.test.ts` | 445 | launch | `src/launch/launcher.ts` | 10 | 119 |
| 21 | `tests/integration/update-bridge.test.ts` (deleted in #2368) | 443 | other:src-root-files | `launchd/update.ts` | 0 | 354 |
| 23 | `tests/unit/dag.test.ts` | 419 | core | `src/page/dag.ts` | 0 | 25 |
| 24 | `tests/unit/page-row-expand.test.tsx` | 419 | core | none | 6 | 1705 | (deleted in the v2 cutover)
| 25 | `tests/unit/shell/runtime-derive.test.ts` (deleted in #4459) | 413 | shell | none | 7 | not recorded |
| 26 | `tests/unit/shell/runtime-hand-settle.test.ts` (deleted in #4459) | 388 | shell | none | 2 | not recorded |
| 27 | `tests/unit/page-row-cells.test.tsx` | 379 | core | none | 2 | 788 | (deleted in the v2 cutover)
| 28 | `tests/unit/thread-index.test.ts` | 36 | launch | `src/t3/thread-index.ts` | 6 | 111 |
| 29 | `tests/unit/launch-ledger.test.ts` | 362 | launch | none | 0 | 73 |
| 30 | `tests/unit/shell/runtime-settle.test.ts` (deleted in #4459) | 356 | core | none | 1 | not recorded |

Top 30 internal files hold 17,896 lines of the 42,300 lines in all internal files.

## Smells

| Smell | Command | Files | Count |
|---|---|---:|---:|
| Call-count and call-order assertions (`toHaveBeenCalledTimes`, `toHaveBeenNthCalledWith`, `toHaveBeenLastCalledWith`, `mock.calls`, `invocationCallOrder`, `toHaveBeenCalledOnce`) | `rg -c 'toHaveBeenCalledTimes\|toHaveBeenNthCalledWith\|toHaveBeenLastCalledWith\|mock\\.calls\|invocationCallOrder\|toHaveBeenCalledOnce' tests/unit tests/integration` (summed) | 128 | 568 (290 unit, 278 integration; `toHaveBeenCalledTimes` alone: 305) |
| `it`/`test`/`describe` titles carrying `#NNN` | `rg -c "^\s*(it\|test\|describe)(\.\w+)*\(\s*[\"'\x60].*#[0-9]{2,}" tests/unit tests/integration` (summed) | 270 | 864 (`it`/`test` titles only: 458 in 127 files) |
| Any `#NNN` token in a test file (titles, comments, strings) | `rg -c '#[0-9]{2,}' tests/unit tests/integration` (summed) | 473 | 2,084 (the analysis script counted 2,264 with a looser pattern) |
| Real-timer `setTimeout(` in a file with no fake-timer or fake-clock reference | `rg -l 'setTimeout\(' tests/unit tests/integration` (58 files), minus files matching `useFakeTimers\|fake-clock\|fakeClock\|FakeClock` | 49 | 82 calls |
| Snapshot assertions (`toMatchSnapshot`, `toMatchInlineSnapshot`) | `rg -l 'toMatchSnapshot\|toMatchInlineSnapshot' tests` | 0 | 0 |
| Golden files (byte-compared brief goldens) | `ls tests/fixtures/brief/golden \| wc -l` and `cat tests/fixtures/brief/golden/*.txt \| wc -l` | 19 golden files | 349 lines |
| Test files over 1,000 lines | `wc -l` over test files | 2 | 2,510 lines |
| Test files over 500 lines | script, `lines > 500` | 32 | n/a |
| Unit file whose subject has a same-stem integration file | stem match, table below | 13 | 2,198 lines |
| Unit file whose subject an integration boundary file imports | import match, table below | 28 more (41 in the union) | 6,123 lines (8,321 in the union) |

No `.snap` files exist (`find tests -name '*.snap' | wc -l` prints 0). Fixtures hold 32 files (`find tests/fixtures -type f | wc -l`).

### Call-count assertions: top files

| File | Count |
|---|---:|
| `tests/integration/auto-fix.test.ts` (deleted in #2368) | 31 |
| `tests/integration/row-actions-effects.test.ts` (deleted in #2477) | 29 |
| `tests/integration/autostart-cleanup.test.ts` (deleted in #2368) | 24 |
| `tests/integration/start-max-threads.test.ts` (deleted in #2477) | 23 |
| `tests/integration/stuck-retry.test.ts` (deleted in #2368) | 21 |
| `tests/unit/api.test.ts` | 20 |
| `tests/integration/follow-up-model-chain.test.ts` | 15 |
| `tests/unit/shell/runtime-wake.test.ts` (deleted in #4459) | 14 |
| `tests/unit/page-rows-hook.test.ts` | 13 |
| `tests/unit/settings-page.test.tsx` | 11 | (deleted in the v2 cutover)

Unit files with 10 or more call-count assertions: `tests/unit/api.test.ts` (20), `tests/unit/shell/runtime-wake.test.ts` (deleted in #4459) (14), `tests/unit/page-rows-hook.test.ts` (13), `tests/unit/settings-page.test.tsx` (11), `tests/unit/follow-up-model.test.ts` (10), `tests/unit/launcher.test.ts` (10).

### Titles with `#NNN`: top files

| File | Count |
|---|---:|
| `tests/unit/shell/row-log.test.ts` | 25 |
| `tests/unit/brief-templates.test.ts` | 22 |
| `tests/integration/automation-runtime.test.ts` (deleted in #2368) | 21 |
| `tests/unit/producer/issue-graph/classify.test.ts` | 21 |
| `tests/unit/shell/runtime-wake.test.ts` (deleted in #4459) | 20 |
| `tests/unit/core/automation.test.ts` | 19 |
| `tests/integration/row-log.test.ts` (deleted in #2368) | 18 |
| `tests/unit/core/facts.test.ts` | 17 |
| `tests/unit/shell/github-source.test.ts` | 16 |
| `tests/unit/core/work.test.ts` | 14 |

### Real-timer sleeps: top files

The count includes deadline timers that a fake would also drive; `setTimeout` used as a plain sleep before an assertion is the flaky form. Read each file before replacing it.

| File | Count |
|---|---:|
| `tests/unit/sync/synced-github-reader.test.ts` (deleted in #2368) | 12 |
| `tests/unit/shell/runtime-derive.test.ts` (deleted in #4459) | 5 |
| `tests/unit/launcher.test.ts` | 3 |
| `tests/integration/bridge-drain.test.ts` (deleted in #2368) | 2 |
| `tests/integration/bridge-startup-rows.test.ts` (deleted in #2368) | 2 |
| `tests/integration/open-during-derive.test.ts` (deleted in #2477) | 2 |
| `tests/integration/remote-environment-feed.test.ts` (deleted in #2368) | 2 |
| `tests/integration/row-actions.test.ts` (deleted in #2304) | 2 |

Only 23 test files call `useFakeTimers` (`rg -l useFakeTimers tests | wc -l`).

### Files over 1,000 lines

| File | Lines | Class |
|---|---:|---|
| `tests/unit/core/automation.test.ts` | 1459 | internal |
| `tests/unit/core/work.test.ts` | 1051 | internal |

### Duplicate coverage

Unit file and integration file share a stem. The integration file runs the same subject through the app or a fake. Delete the unit file after reading it against the integration file and moving any case the integration file lacks.

| Unit file | Lines | Same-stem integration file |
|---|---:|---|
| `tests/unit/shell/row-log.test.ts` | 520 | `tests/integration/row-log.test.ts` (deleted in #2368) |
| `tests/unit/page-rows.test.tsx` | 490 | `tests/integration/page-rows.test.ts` (deleted in #2368) |
| `tests/unit/launch/autostart.test.ts` | 126 | `tests/integration/autostart.test.ts` (deleted in #2368) |
| `tests/unit/shell/log-rotation.test.ts` | 116 | `tests/integration/log-rotation.test.ts` |
| `tests/unit/bridge-lock.test.ts` (deleted in #3047) | 114 | `tests/integration/bridge-lock.test.ts` (deleted in #2368) |
| `tests/unit/verify-daily.test.ts` | 103 | `tests/integration/verify-daily.test.ts` |
| `tests/unit/swarm.test.ts` | 73 | `tests/integration/swarm.test.ts` |
| `tests/unit/launch/autostart-allowlist.test.ts` | 69 | `tests/integration/autostart-allowlist.test.ts` (deleted in #2368) |
| `tests/unit/open-thread.test.ts` | 41 | `tests/integration/open-thread.test.ts` (deleted in #2477) |
| `tests/unit/marker-sync.test.ts` | 40 | `tests/integration/marker-sync.test.ts` |
| `tests/unit/verify-live.test.ts` | 39 | `tests/integration/verify-live.test.ts` |
| `tests/unit/frame-supply.test.ts` | 28 | `tests/integration/frame-supply.test.ts` (deleted in #2368) |

Unit file whose subject is imported by an integration file that drives an HTTP route, CLI or port fake. These 28 files total 6,123 lines. The 12 largest:

| Unit file | Lines | Subject | Integration boundary files that import the subject |
|---|---:|---|---:|
| `tests/unit/core/work.test.ts` | 1051 | `src/core/work.ts` | 14 (for example `tests/integration/automation-runtime.test.ts` (deleted in #2368)) |
| `tests/unit/shell/t3-source.test.ts` | 902 | `packages/agent/src/source/t3-source.ts` | 2 (for example `tests/integration/start-slow-t3-read.test.ts` (deleted in #2477)) |
| `tests/unit/shell/github-source.test.ts` | 757 | `packages/hub/src/github-read/github-source.ts` | 2 (for example `tests/integration/classifier-rows.test.ts` (deleted in #2304)) |
| `tests/unit/launcher.test.ts` | 445 | `src/launch/launcher.ts` | 2 (for example `tests/integration/shared-ledger.test.ts` (deleted in #2368)) |
| `tests/unit/thread-index.test.ts` | 36 | `src/t3/thread-index.ts` | 1 |
| `tests/unit/shell/action-target.test.ts` | 271 | `packages/hub/src/rows/action-target.ts` | 11 (for example `tests/integration/brief-policy.test.ts`) |
| `tests/unit/shell/policy-source.test.ts` | 222 | `packages/hub/src/github-read/policy-source.ts` | 1 (for example `tests/integration/brief-policy.test.ts`) |
| `tests/unit/context-bundle.test.ts` | 201 | `src/templates/context-bundle.ts` | 1 (for example `tests/integration/brief-policy.test.ts`) |
| `tests/unit/state/shared-prefs.test.ts` | 184 | `src/state/shared-prefs.ts` | 1 (for example `tests/integration/autostart-allowlist.test.ts` (deleted in #2368)) |
| `tests/unit/rpc.test.ts` | 176 | `src/t3/rpc.ts` | 7 (for example `tests/integration/automation-runtime.test.ts` (deleted in #2368)) |
| `tests/unit/producer/common/t3db.test.ts` | 147 | `src/producer/common/t3db.ts` | 1 (for example `tests/integration/threads-cli.test.ts`) |
| `tests/unit/producer/picker/review-items.test.ts` | 140 | `src/core/review-items.ts` | 1 (for example `tests/integration/review-panel-live.test.ts` (deleted in #2304)) |

An integration import of the subject is evidence that a route reaches it. It does not show the integration file asserts every case the unit file asserts; compare before deleting.

## Slowest test files

Source: `tests/test-durations.json` (last committed 2026-11-03). Command: `node -e` sum and sort over its entries. It holds 361 entries (6 name files that no longer exist) and covers 355 of the 564 current test files. Total: 226,195 ms (about 226 s of summed file time), of which `tests/unit` entries sum to 125,253 ms, `tests/integration` entries to 100,942 ms, and the 37 `tests/unit/*.tsx` jsdom files to 85,375 ms (38% of the total). The 20 slowest files sum to 110,731 ms (49%).

| # | File | ms |
|---:|---|---:|
| 1 | `tests/unit/page-keyboard-and-pickers.test.tsx` | 14,053 | (deleted in the v2 cutover)
| 2 | `tests/unit/page-row-actions.test.tsx` | 11,940 | (deleted in the v2 cutover)
| 3 | `tests/unit/page-rows.test.tsx` | 7,841 | (deleted in the v2 cutover)
| 4 | `tests/unit/page-app-rows.test.tsx` | 6,834 | (deleted in the v2 cutover)
| 5 | `tests/unit/settings-page.test.tsx` | 6,293 | (deleted in the v2 cutover)
| 6 | `tests/unit/page-dependency-and-live-reload.test.tsx` | 6,224 | (deleted in the v2 cutover)
| 7 | `tests/integration/derive-cold-start.test.ts` (deleted in #2368) | 6,136 |
| 8 | `tests/integration/remote-environment-health.test.ts` (deleted in #2368) | 6,109 |
| 9 | `tests/integration/remote-environment-threads.test.ts` (deleted in #2368) | 5,221 |
| 10 | `tests/integration/remote-environment-feed.test.ts` (deleted in #2368) | 4,673 |
| 11 | `tests/unit/page-saved-views.test.tsx` | 4,396 | (deleted in the v2 cutover)
| 12 | `tests/integration/relay.test.ts` | 4,111 |
| 13 | `tests/integration/cli-bundle.test.ts` | 3,955 |
| 14 | `tests/unit/page-sort-filter.test.tsx` (deleted in #2267) | 3,692 |
| 15 | `tests/unit/devtools-timeouts.test.ts` | 3,483 |
| 16 | `tests/unit/page-row-menu.test.tsx` | 3,306 | (deleted in the v2 cutover)
| 17 | `tests/integration/t3-request-deadline.test.ts` | 3,239 |
| 18 | `tests/integration/views-api.test.ts` (deleted in #2368) | 3,221 |
| 19 | `tests/unit/t3-db-watch-wal.test.ts` | 3,060 |
| 20 | `tests/unit/page-row-grammar.test.tsx` | 2,944 | (deleted in the v2 cutover)

Ten of the 20 slowest files are jsdom page tests in `tests/unit`. Cut jsdom tests of layout constants and hook internals first.

## Pruning plan

Order is by evidence strength: tests with no live subject, then tests with a same-stem integration file, then tests whose subject an integration file already imports, then groups of internal tests by assumed share. Line counts for steps 1 to 3 are measured; step 4 uses an assumed share and is an estimate. Step 1 ran in #1828, which deleted both source files and both tests; this file does not track the other steps.

| Step | Delete or fold | Files | Lines removed | Boundary test that keeps the behavior |
|---:|---|---:|---:|---|
| 1 | `tests/unit/producer/common/snooze.test.ts` (deleted in #1828) (77) and `epic-state.test.ts` (100), with their sources `src/producer/common/snooze.ts` (deleted in #1828) (89) and `epic-state.ts` (87). `rg -lw parseSnooze src` and `rg -lw epicState src` find no caller outside the file (and a comment in `option-status.ts`). | 2 | 177 | None needed; no caller exists. |
| 2 | The 13 same-stem duplicates in the table above: `shared-start-queue` (439), `row-log` (520), `page-rows.test.tsx` (490), `autostart` (126), `bridge-lock` (114), `log-rotation` (116), `verify-daily` (103), `autostart-allowlist` (69), `swarm` (73), `open-thread` (41), `marker-sync` (40), `verify-live` (39), `frame-supply` (28). | 13 | 2,198 | The same-stem file in `tests/integration/` (listed in the table). Move any case it lacks first. |
| 3 | The 28 direct-import duplicates: `core/work.test.ts` (1,051), `shell/t3-source.test.ts` (902), `shell/github-source.test.ts` (757), `launcher.test.ts` (445), `thread-index.test.ts` (373), `shell/action-target.test.ts` (271), `shell/policy-source.test.ts` (222), `context-bundle.test.ts` (201), and 20 smaller ones. Assumed share removed: 60%. | 28 (fold) | about 3,670 | `tests/integration/automation-runtime.test.ts` (deleted in #2368), `bindings.test.ts`, `explain-cli.test.ts` (for `work`); `start-slow-t3-read.test.ts`, `synced-bridges.test.ts` (for `t3-source`); `classifier-rows.test.ts`, `thread-record.test.ts` (for `github-source`); `shared-ledger.test.ts` (for `launcher`); `thread-on-this.test.ts` (for `thread-index`); `brief-policy.test.ts` (for `action-target`, `policy-source`, `context-bundle`). |
| 4 | The remaining 221 internal unit files, assumed share removed per group: `core` 60% of 9,346 lines; `page` 40% of 5,469; `producer` 40% of 2,417; `t3` 40% of 1,806; `state` 40% of 1,379; `shell` 40% of 1,212; `launch` 40% of 647; `github-mirror` 30% of 1,413; `model-select` 30% of 1,134; `templates` 30% of 884; `src-root-files` 30% of 801; `frame` 30% of 781; `config` 30% of 491; `github-app` 30% of 216. | 221 (fold) | about 12,500 | `core`: `tests/integration/page-rows.test.ts` (deleted in #2368), `work-graph-rows.test.ts`, `thread-rows.test.ts` through `/api` row routes. `page`: keep jsdom tests that render a row, menu or keyboard path; no integration test renders DOM today (`rg -l 'jsdom\|@testing-library' tests/integration` prints nothing), so the jsdom tests are the page boundary and the cut is limited to layout-constant and hook-internal tests. `github-mirror`: new boundary test through `createGithubMirror` with the relay fake. Others: the group's own `tests/integration` files. |
| | **Total** | 264 internal unit files in scope | **about 18,500** | 20% of 92,405 test lines; 32% of 58,694 unit lines |

Step 4 shares are judgments, not measurements. A smaller share (half of each) gives about 6,250 lines for step 4 and about 12,300 overall.

### Rewrites that keep the file

These unit files stay but lose call-count and call-order assertions, replacing them with an assertion on the fake's recorded final state: `tests/unit/api.test.ts` (20), `tests/unit/shell/runtime-wake.test.ts` (deleted in #4459) (14), `tests/unit/page-rows-hook.test.ts` (13), `tests/unit/settings-page.test.tsx` (11), `tests/unit/follow-up-model.test.ts` (10), `tests/unit/launcher.test.ts` (10). Integration files with the most counts: `auto-fix.test.ts` (31), `row-actions-effects.test.ts` (29), `autostart-cleanup.test.ts` (24), `start-max-threads.test.ts` (23), `stuck-retry.test.ts` (21).

### Rules to add to the suite

James set the line between unit and integration tests on 2026-11-05:

- **A unit test stays when its function hides logic an API response can't show:** math (budgets, percentiles, time windows), regexes and parsers (the thread-ending grammar, marker text), state-table transitions, diffs and digests. These run as table-driven cases against one pure function.
- **A unit test goes when its function only moves or reshapes data:** field mapping, pass-through wiring, "returns an array". TypeScript types and the boundary integration tests cover that code.
- **Steps 3 and 4 above follow this line.** A folded or trimmed file keeps its cases for logic of the first kind and drops the rest; the split's rewrites delete tests whose code goes.

- A new unit file for a src file that has no route, CLI or port entry needs a line in its PR body naming the entry that cannot reach it.
- A test title carries the behavior; the `#NNN` goes in a comment above the `describe`.
- A test that needs time uses `tests/helpers/fake-clock.ts`; `setTimeout` as a sleep fails review.
