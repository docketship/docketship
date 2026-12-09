# audit-verify: measures flux-run health from GitHub, T3 and the ledger, and checks merged and open work against its Done-when items

Paths: `src/audit/`, `src/verify/`, `src/cli/commands/audit-cli.ts`, `src/cli/commands/audit-daily-cli.ts`, `src/cli/commands/verify-daily-cli.ts`, `src/cli/commands/epic-verify-cli.ts`, `src/done-check/done-check.ts`, `src/done-check/done-check-sweep.ts`, `src/cli/commands/row-log-audit-cli.ts`
Size: 3137 source lines in 28 files (audit 815, verify 896, root CLIs and done-check 1426); tests 10 unit files, 11 integration files, 0 contract files (by filename and import: `audit*`, `verify*`, `done-check*`, `journey*`, `feature-map*`, `swarm`, `row-log-audit`, `epic-verify`).

## Inputs

| Input | Format | Entry point |
|---|---|---|
| Open PRs, labelled issues and merged PRs of one repo (`gh` JSON) | `AuditPr`, `AuditIssue`, `MergedPr` `src/audit/types.ts:33,41`, `src/verify/daily.ts:93` | `readOpenPrs` `src/audit/github-source.ts:75`, `readLabelledIssues` `src/audit/github-source.ts:115`, `readMergedPrs` `src/audit/github-source.ts:128` |
| T3 `statev2.sqlite` (read-only) | `T3AuditThread` `src/audit/types.ts:19` | `readRepoThreads` `src/audit/t3-source.ts:28`, `readOpenThreads` `src/audit/threads-report.ts:177` |
| Local `picker.db` tables `row_log` and ledger (read-only) | `LedgerFailure` `src/audit/types.ts:27`, `LedgerState` `src/audit/threads-report.ts:187` | `readLedgerFailures` `src/audit/ledger-source.ts:11`, `readLedgerState` `src/audit/threads-report.ts:196` |
| Feature map files `verify/features/*.md` (`## Covers`, journeys) | markdown parsed by regex | `parseJourneys` `src/verify/journeys.ts:57`, `parseCovers` `src/verify/feature-map.ts:29` |
| Develop head of a repo checkout, built in a scratch worktree and read with `drive snapshot` | `DriveSnapshot` from `src/sandbox/drive-snapshot.ts` | `observeDevelopHead` `src/verify/daily-observe.ts:100` |
| PR body Done-when lines (`cmd:`, `journey:`) | markdown parsed by `parseDoneCheckItems` | `src/done-check/done-check.ts:89` |
| This Mac's `~/.config/docketship/leak-denylist.txt`, and the same file on the `leakDenylistPeer` host over `ssh` | one term per line, `#` comments | `compareLeakDenylists` `src/audit/leak-denylist-check.ts` |
| CLI argv for 7 subcommands | string arrays | `auditMain` `src/cli/commands/audit-cli.ts:143`, `auditDailyMain` `src/cli/commands/audit-daily-cli.ts:231`, `verifyDailyMain` `src/cli/commands/verify-daily-cli.ts:202`, `epicVerifyMain` `src/cli/commands/epic-verify-cli.ts:122`, `doneCheckMain` `src/done-check/done-check.ts:1461`, `rowLogMain` `src/cli/commands/row-log-audit-cli.ts:192`, `auditThreadsMain` `src/audit/threads-report.ts:251` |
| Agent start and timer: stale `done-check-*` scratch worktrees | `GitRunner` calls | `sweepDoneCheckWorktrees` `src/done-check/done-check-sweep.ts:49`, called from `packages/agent/src/sweeps.ts:58` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| Stop-measure table per repo and window | `Measure[]` `src/audit/types.ts:49`, text via `renderAudit` `src/audit/render.ts:6` | `computeMeasures` `src/audit/measures.ts:171` |
| Settle-invariant report (exit 0 when every open thread works or waits on a person) | `ThreadsReport` `src/audit/threads-report.ts:56` | `classifyThreads` `:114` |
| Daily digest comment on a GitHub issue | markdown table per repo; a `## Leak denylists` line (`match`, `split` with two sha256 values, or `not compared`) when `leakDenylistPeer` is set | `runAuditDaily` `src/cli/commands/audit-daily-cli.ts:114` |
| Verdict line per feature, one issue per regressed feature, JSON record per repo | `FeatureResult` `src/verify/daily.ts:11`; `VerifyDailyRecord` `src/verify/daily-record.ts:23` at `<config dir>/verify-daily/` | `runVerifyDaily` `src/cli/commands/verify-daily-cli.ts:152`, `writeVerifyRecord` `src/verify/daily-record.ts:30` |
| Commit status `docketship/done-when`, PR comment, `## Handoff` check-offs on closing issues | status context `src/done-check/done-check.ts:52` | `executeDoneCheck` `src/done-check/done-check.ts:468` |
| Epic settled by evidence file (`gh` label and comment writes) | `EpicVerifyIo` `src/cli/commands/epic-verify-cli.ts:11` | `runEpicVerify` `src/cli/commands/epic-verify-cli.ts:116` |
| Row-log pattern report | text or `--json` | `rowLogMain` `src/cli/commands/row-log-audit-cli.ts:192` |
| Swarm and journey result for the T3 feed | `JourneyRunOutcome` `src/verify/swarm.ts:19` | `createJourneyHost` `src/verify/journey-run.ts:50` |

## Formats

| Type | Defined | Runtime check |
|---|---|---|
| `AuditWindow`, `Measure`, `AuditPr` | `src/audit/types.ts:4,49,33` | none; built by the readers from `gh` JSON and SQL rows |
| `VerifyDailyRecord` | `src/verify/daily-record.ts:23` | zod `VerifyDailyRecordSchema` on read |
| `DailyObservation` (the feature files, the actions and subcommands, one sandbox snapshot) | `src/cli/commands/verify-daily-cli.ts:23` | none |
| `DoneCheckItem`, `ItemResult` | `src/done-check/done-check.ts:65,211` | zod is imported; Done-when lines are parsed by regex |
| `Journey` (read-only checks on a snapshot) | `src/verify/journeys.ts:18` | regex grammar in `parseJourneys` |
| `QuestionCategory` (7 categories) | `src/audit/threads.ts:5` | regex classifier (`:22-27`), no second grader (comment `:2-3`) |
| Feature file `## Covers` lines | `src/verify/feature-map.ts:7` | text parse, then guard test |
| `MergedPr` | `src/verify/daily.ts:93` | none; `src/audit/github-source.ts:6` imports it from `src/verify/` (reader `:130` casts `gh` JSON to it) while `src/verify/daily.ts:3` imports `AuditWindow` from `audit/` |

`src/audit/` and `src/verify/` import each other's types.

## Depends on, used by

- Imports from: `ports`, `core` (`checks`, `facts`, `model`, `action-spec`), `t3/db`, `producer` (`issue-graph/fetch`, `common/git`, `picker/tracker`, `picker/issue-marker-write`), `sandbox` (`drive-cli`, `drive-snapshot`), `config`, `local-config`, `registry`, `policy/default-config`, `policy-cli`, `cli/args`, `util`.
- Imported by (`rg -l` over `src` and `packages/*/src`): `src/audit/` is imported by `audit-cli`, `audit-daily-cli`, `row-log-audit-cli`, `explain-cli` and `src/verify/daily.ts`. `src/verify/` by `producer/issue-graph/classify`, `templates/briefs`, `audit/measures`, `audit/github-source`, `audit-daily-cli`, `verify-daily-cli`, `verify-live`, `swarm-cli` and `done-check`. `done-check` by `post-merge`, `done-check-lint`, `cli/commands`, `src/verify/journey-run.ts`, and the agent (`packages/agent/src/check-runs.ts`, `commands.ts`, `t3-live.ts`). `done-check-sweep` by `packages/agent/src/sweeps.ts`. `pickDoneChecks` by `packages/hub/src/automation-launch-rules.ts`. Each root `*-cli.ts` by `cli/commands` (`audit-cli` is also imported by `audit-daily-cli` and `verify-daily-cli` for `errorLine` and `defaultAuditLoader`; `verify-daily-cli` by `src/verify/daily-observe.ts`).

## Documented

| Doc | Matches code? |
|---|---|
| `reqts/auto-done-check.md:9` | Names `pickDoneChecks` in `src/launch/autostart.ts`; the function exists there and `packages/hub/src/automation-launch-rules.ts:258` calls it. |
| `reqts/done-check-journeys.md`, `reqts/swarm.md`, `reqts/inbox-9-epic-states.md` | Cover `journey:` items, `swarm`, and `epic-verify`. `reqts/swarm.md:13` names the transport of the journey host: the hub route `POST /api/machines/{id}:journey` and the agent's `journey-run` command (the feed server it replaced was deleted in #4012). |
| `verify/features/*.md` (11 files) and `verify/features/README.md` | Feature map the guard checks (`src/verify/feature-map.ts`); `tests/unit/feature-map-guard.test.ts:23` reads `src/cli/commands.ts`, matching `parseSubcommands` at `src/verify/feature-map.ts:19`. |
| `docs/analysis/2026-10-24-flux-run-audit/REPORT.md` | Source of the audit targets; `src/audit/measures.ts:1-2` cites it. |
| `audit`, `audit-daily`, `verify-daily` | No `reqts/` file. The code headers (`src/cli/commands/audit-cli.ts:1`, `src/cli/commands/audit-daily-cli.ts:1`, `src/cli/commands/verify-daily-cli.ts:1`) are the only spec. |

## Clarity

Grade 3.

- `src/done-check/done-check.ts` is 610 lines in one file: item parsing (`:68`), write detection (`:105`), the run (`:253-365`), Node and pnpm shims (`:366-500`), checkout build (`:501`) and page read (`:508`).
- `src/audit/threads-report.ts:251` holds a CLI entry (`auditThreadsMain`) inside `audit/`, while `audit-cli.ts` at the root dispatches to it; `audit --threads` is a second command inside `audit`.
- `src/audit/threads.ts:22-27` classifies question text with regexes copied from a one-off report, and the header says no second grader checks them.
- `src/verify/feature-map.ts:27,34` parses `src/core/action-spec.ts` and `src/cli/commands.ts` as text with regex, so a rename of `ACTION_SPEC` or `name: '...'` layout breaks the guard.
- `src/verify/swarm.ts` and `src/verify/journey-run.ts` serve `swarm` and the T3 feed, not `verify-daily`; they sit in `verify/` with 8 other files of a different purpose.
- `observeDevelopHead` takes an unused `_repo` parameter (`src/verify/daily-observe.ts:100`).
- `src/cli/commands/audit-cli.ts:27-135` exports `errorLine` and `defaultAuditLoader`, which two other CLI files import; a shared helper lives in a command file.
- Seven root files are named `*-cli.ts` yet only `cli/commands.ts` calls each of them.

## Tests

| Test | Boundary or internal |
|---|---|
| `tests/integration/audit-cli.test.ts` (7), `audit-daily.test.ts` (15), `audit-threads-*.test.ts` (3 files), `verify-daily.test.ts` (9), `row-log-audit-cli.test.ts` (3), `swarm.test.ts` (11), `verify-live.test.ts`, `verify-epic.test.ts`, `auto-done-check.test.ts` | CLI boundary with injected `gh`, T3 db and observer. Keep. |
| `tests/unit/done-check.test.ts` (690 lines, 49 cases, 3 call-count asserts) | Mixed: parser, shim and run tests in one file. Split by concern or keep as one boundary file. |
| `tests/unit/done-check-sweep.test.ts` (7), `journeys.test.ts` (16), `journey-run.test.ts`, `feature-map-guard.test.ts`, `audit-measures.test.ts`, `audit-github-source.test.ts`, `audit/threads-report.test.ts`, `epic-verify-cli.test.ts` | Pure-function or injected-port tests. Keep. |
| `src/verify/daily-observe.ts:3` | The picker-sandbox half of the observer has no test. `tests/integration/verify-daily-flux-journeys.test.ts` runs the flux half (`scripts/flux-ctl journey --env develop --read-only`, docketship#4171) on fake ports. |
| `src/audit/threads-report.ts` | Unit test covers `classifyThreads`; `readOpenThreads` and `readLedgerState` (real SQLite readers) have no direct test named in `tests/unit/audit/`. |

## Lean-down

| Candidate | Evidence |
|---|---|
| About 20 exports with 0 outside references (`MeasureOptions`, `LedgerState`, `ThreadsAuditIo`, `AuditQuestion`, `ProviderDeaths`, `FeatureMapVerdict`, `Journey`, `LiveJourneyDeps`, `AuditIo`, `AuditLoaderConfig`, `AuditDailyIo`, `DoneCheckItem`, `ItemResult`, `RowLogIo`, others) | Per-name `rg -lw` over `src`, `relay/src`: 0 files outside the defining file. Drop `export` on the ones with 0 test references too. |
| `_repo` parameter on both `observe*Head` functions | Unused (underscore name); callers pass it. |
| `src/audit/threads.ts` question classifier | Regex grader with no second check; keep until the question-tier work (`reqts/question-tiers.md`) replaces it. |
| `src/cli/commands/row-log-audit-cli.ts` (222 lines) | One invoker class: tests only (`tests/integration/row-log-audit-cli.test.ts`); no script, hook, launchd job or brief runs `docketship row-log`. Blocker: #1334 owner. |

## Questions for James

- Does `docketship row-log audit` still have a user, or does it go?
- Should `src/verify/swarm.ts` and `src/verify/journey-run.ts` move to the swarm module?
- Should `done-check.ts` split into a parser, an environment shim and a runner?
