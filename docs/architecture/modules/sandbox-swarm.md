# sandbox-swarm: runs a throwaway hub for driving and recording, fans a journey out to a joined machine through the hub, and lists new unused exports

Paths: `src/sandbox/`, `src/cli/commands/swarm-cli.ts`, `src/raptor/`, `src/cli/commands/raptor-cli.ts`
Size: 1342 source lines in 16 files (sandbox 989, raptor 146, `swarm-cli.ts` 125, `raptor-cli.ts` 74); tests 10 unit files, 3 integration files, 0 contract files (`sandbox`, `drive-*`, `swarm`, `raptor-*`, `journey-run`, `sandbox-fixtures`).

## Inputs

| Input | Format | Entry point |
|---|---|---|
| `docketship sandbox up\|down\|status\|t3 stop\|start` argv | string array; `--json`, `--dir` | `sandboxCommand` `src/sandbox/commands.ts:13`, `sandboxMain` `src/sandbox/sandbox-cli.ts:223` |
| `docketship drive snapshot\|click\|screenshot\|record start\|stop` argv | string array | `driveCommand` `src/sandbox/commands.ts:30`, `driveMain` `src/sandbox/drive-cli.ts:80`, `recordMain` `src/sandbox/drive-record.ts:115` |
| Child entry points the sandbox spawns | argv of detached node processes | `runSandboxHubMain` `src/sandbox/hub.ts:42`, `runFakeT3Main` `src/sandbox/fake-t3.ts:35`, `runRecorderMain` `src/sandbox/drive-record.ts:132` |
| Sandbox pointer and `sandbox.json` | `SandboxState` `src/sandbox/state.ts:9` | `readState` `:25`, `readPointer` `:37`, `resolveStateDir` `:55` (env `DOCKETSHIP_SANDBOX_DIR`) |
| Picker page in headless Chromium (`playwright-core`) | DOM read by `readPage` inside the browser | `open` `src/sandbox/drive-cli.ts:48`, `readPage` `src/sandbox/drive-snapshot.ts:41` |
| `docketship swarm <feature>/<name> --n --env [--sha] [--parallel]` | argv; `DOCKETSHIP_HUB_URL` and the hub token | `swarmMain` `src/cli/commands/swarm-cli.ts:116`, `executeSwarm` `:77` |
| `docketship raptor candidates --base --head [--limit] [--json]` | argv; `git diff --numstat --no-renames`, `git log -S` | `raptorMain` `src/cli/commands/raptor-cli.ts:48`, `findCandidates` `src/raptor/candidate-finder.ts:18` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| Two child processes (fake T3, hub) on spare ports in a temp state directory with prefix `docketship-sandbox-` | `sandbox.json` | `sandboxMain` `src/sandbox/sandbox-cli.ts:223` |
| Page snapshot, click result, PNG, WebM video | `DriveSnapshot` `src/sandbox/drive-snapshot.ts:45`, files | `driveMain`, `recordMain` |
| Seeded fixture data (repo `acme/widgets`, epic, stories, parked question, remote `macbook`) | `Graph`, shell JSON | `sandboxGraph` `src/sandbox/fixtures.ts:30`, `sandboxRemoteShell` `src/sandbox/fixtures.ts:64`, `seedSandboxDir` `src/sandbox/fixtures.ts:94` (the fixture git checkout) |
| Swarm result: pass rate, p50, p95, one line per run (exit 0, 1, 2) | text from `formatSwarm` `src/verify/swarm.ts:69` | `executeSwarm` `src/cli/commands/swarm-cli.ts:77` |
| `POST /api/machines/{id}:journey` requests to the hub (it sends the agent a `journey-run` command) | `{ ref, sha }` JSON, reply `RemoteRun` `src/verify/swarm.ts:6` | `runSwarm` `src/verify/swarm.ts:92` |
| Ranked deletion candidates | `CandidateReport` `src/raptor/types.ts:25` (zod `CandidateReportSchema` `:17`); text or `--json` | `raptorMain` (exit 0, 1 git failed, 2 bad args) |

## Formats

| Type | Defined | Runtime check |
|---|---|---|
| `SandboxState` | `src/sandbox/state.ts:9` | `readJson` without a schema |
| `DriveSnapshot`, `DriveRow`, `DriveAction`, `DriveAsk` | `src/sandbox/drive-snapshot.ts:4-49` | none; built by `readPage` and `readAsks` in the browser |
| `CandidateReport`, `DeletionCandidate` | `src/raptor/types.ts:15,25` | zod schema defined, but `raptorMain` builds the object itself; only `tests/` parse with it (`CandidateReportSchema` has 1 test reference, 0 `src`) |
| `RemoteRun`, `JourneyRunOutcome` | `src/verify/swarm.ts:6,19` | zod `RemoteRunSchema.safeParse` at `src/cli/commands/swarm-cli.ts:53`; a body that does not parse counts as a gap |
| Hub target for swarm | `hubTargetOf` (`src/config/env-file.ts:69`) over the hub URL and token variables | none |

`DriveSnapshot` is imported by `src/verify/*`, `src/done-check/done-check.ts` and `src/cli/commands/verify-live.ts`, so the verify code depends on the sandbox type.

## Depends on, used by

- Imports from: `startHubSandbox` in `packages/hub/src/sandbox.ts` (loaded by `src/sandbox/hub.ts:53`), `@docketship/contracts`, `view-ops`, `json-file`, `core/work`, `producer/issue-graph/schema`, `cli/page-paths`, `ports`, `util`, `playwright-core`; `src/cli/commands/swarm-cli.ts` and `src/cli/commands/raptor-cli.ts` add `config`, `env-file`, `producer/common/git`, `src/verify/swarm.ts`.
- Imported by (`rg -l` over `src` and `packages/*/src`): `src/sandbox/` by `src/verify/daily-observe.ts`, `src/verify/daily.ts`, `src/verify/journeys.ts`, `src/verify/journey-run.ts`, `cli/commands`, `verify-live`, `done-check`, `verify-daily-cli`. `raptor/` by `raptor-cli` only. `swarm-cli` and `raptor-cli` by `cli/commands` only.
- `playwright-core` sits in `dependencies` (`package.json:76`, after the `"dependencies"` key at `:69`), so a production install carries a browser driver for developer commands.

## Documented

| Doc | Matches code? |
|---|---|
| `reqts/swarm.md` (status `draft`, 2026-11-03) | Matches `src/cli/commands/swarm-cli.ts` usage line and exit codes 0, 1, 2. Its transport is `POST /api/machines/{id}:journey` on the hub; the feed server it named was deleted in #4012. Status still says draft while the command is registered (`src/cli/commands.ts`). |
| `reqts/raptor-review.md` (status `draft (not approved)`) | The loop design cites `skills/docketship-issue-loop/SKILL.md:439-451` (deleted in chore/docketship-audit-cleanup) and describes the whole raptor cycle; only `raptor candidates` is built. `src/raptor/` is not described by file. |
| `verify/features/sandbox-drive.md` | The feature file lists `sandbox` and `drive` subcommands and journeys. That file is the nearest spec; no `reqts/` file covers the sandbox. |
| Code headers of `src/sandbox/*.ts` | Each cites `docketship#947` or `#1092`; they are the spec of record. |

## Clarity

Grade 4 for `sandbox/` and `raptor/`, 3 for the placement of the two root CLIs.

- `src/sandbox/hub.ts:1-2` states the design: `sandbox up` starts a hub that serves the picker page and `/api` over the fixture issue graph, with `HOME` set to a directory inside the sandbox.
- `src/sandbox/commands.ts` (26 lines) only routes two top-level commands to four files.
- `src/sandbox/drive-record.ts` (189 lines) holds the recorder child, the stop handshake through a request file, and the video path logic.
- `src/cli/commands/swarm-cli.ts` (root) and `src/verify/swarm.ts` split the swarm into two folders: the CLI and transport at the root, the pure statistics under `verify/`.
- `src/raptor/exports.ts:1-5` finds exported names by line-anchored regex (`DECLARATION`, `EXPORT_LIST`), which misses `export default`, multi-line `export {` lists and re-exports with `from`.
- `src/raptor/candidate-finder.ts:18` runs one `git log -S` per symbol; cost grows with the diff.
- The two root CLIs are named `swarm-cli.ts` and `raptor-cli.ts` while `sandbox/commands.ts` holds the sandbox equivalents inside the folder.

## Tests

| Test | Boundary or internal |
|---|---|
| `tests/integration/sandbox.test.ts` (7 cases, 0 call counts) | CLI boundary: real child processes in a temp dir. Keep. |
| `tests/integration/swarm.test.ts` (11), `tests/unit/swarm.test.ts` (7) | Fake hub over HTTP, the journey host and gate, and pure statistics. Keep. |
| `tests/integration/raptor-candidates.test.ts`, `tests/unit/raptor-cli.test.ts` (4) | CLI boundary with a temp git repo, and an injected git. Keep. |
| `tests/unit/raptor-exports.test.ts` (6), `raptor-diff-stat.test.ts` (4) | Pure parsers. Keep. |
| `tests/unit/drive-snapshot.test.tsx` | Runs `readPage` over the real `App` in jsdom (header `src/sandbox/drive-snapshot.ts:1-3`). Keep. | (deleted in the v2 cutover)
| `tests/unit/drive-record.test.ts`, `journey-run.test.ts` | Unit with injected io. |
| Playwright paths in `drive-cli.ts` `open` | `src/sandbox/drive-cli.ts:50` launches a real Chromium; `rg "playwright" tests` finds only `tests/integration/sandbox.test.ts:56` (an `external` bundle option); I did not find a test that launches Chromium through `open`. |

## Lean-down

| Candidate | Evidence |
|---|---|
| `DriveIo`, `RecordIo`, `DriveAction`, `SandboxPaths`, `SandboxIo`, `FindCandidatesInput`, `FileStat`, `RaptorIo`, `RaptorDeps` exports | 0 references outside own file in `src` and `tests`. Drop `export`. |
| `CandidateReportSchema` | 0 `src` references; 1 test. Either parse with it in `raptorMain` or drop the schema. |
| `swarm` subcommand | Invokers: 2 test files and `reqts/swarm.md`; no script, hook, launchd job, skill or brief runs it (`rg "docketship swarm"` over `scripts hooks commands launchd tools` returns 0). Status `draft` in `reqts/swarm.md:3`. Blocker: epic #1055. |
| `src/sandbox/fake-t3.ts` and `fixtures.ts` remote parts | Used by `sandbox up`; `tests/unit/sandbox-fixtures.test.ts` (deleted in #2252) covered them directly. No deletion. |
| `playwright-core` in `dependencies` | Move to `devDependencies` if `sandbox` and `drive` stay developer-only; `src/cli/commands.ts` loads them lazily (the file's header comment says so). |

## Questions for James

- Should `playwright-core` move to `devDependencies`?
- Does `docketship swarm` ship, or does `reqts/swarm.md` stay a draft?
- Should `src/cli/commands/swarm-cli.ts` and `src/verify/swarm.ts` join under one folder?
