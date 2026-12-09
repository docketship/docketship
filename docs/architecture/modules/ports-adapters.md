# ports-adapters: the six interfaces production code uses to reach GitHub, git, T3, stored state, the clock and the environment, and the lint that enforces them

Paths: `src/ports/`, `src/adapters/`, `scripts/lint-io.ts`
Size: 465 source lines in 9 files under `src/` (ports 153, adapters 312) plus 278 lines in `scripts/lint-io.ts`; tests 1 unit file for the lint (`tests/unit/lint-io.test.ts`), 1 for composition (`tests/unit/ports/compose.test.ts`), 1 for process abort (`tests/unit/adapters/process-abort.test.ts`), fakes in `tests/helpers/fakes/` (13 files), 0 integration, 0 contract files.

## Inputs

| Input | Format | Entry point |
|---|---|---|
| Any `ports()` call from production code (122 `src` files import `src/ports/`; 88 files call `ports()`) | `Ports` record `src/ports/types.ts:128` | `ports()` `src/ports/index.ts:11` |
| Overrides from a test | `Partial<Ports>` | `createPorts` `src/ports/compose.ts:5`, `installPorts` `tests/helpers/install-ports.ts` (test files call it; `src/ports/index.ts` exports no setter) |
| `gh`, `git`, `open` and other programs | argv string array, `RunOptions` `src/ports/types.ts:9` | `runProgram` `src/adapters/process.ts:102`, `runProgramSync` `src/adapters/process.ts:132`, `spawnDetachedProgram` `src/adapters/process.ts:153` |
| Global `fetch`, `process.env`, `Date.now`, `setTimeout`, `os.homedir`, `node:sqlite` | globals read at call time | `src/adapters/node.ts:16-55` |
| Source files of `src/` (the lint scans them) | `.ts` and `.tsx` parsed by `oxc-parser` | `scripts/lint-io.ts:266` |
| Worker thread messages for off-thread T3 reads | `HttpWorkerRequest` `src/adapters/t3-http-worker.ts:17`, `T3WorkerChannel` `src/adapters/t3-worker-channel.ts:6` | `httpWorkerMain` `src/adapters/t3-http-worker.ts:35`, `sqliteWorkerMain` `src/adapters/t3-sqlite-worker.ts:33` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| `RunResult` `{ stdout, stderr }`, or `RunError` on failure | `src/ports/types.ts:28,34` | every `Program.run` and `runSync` `src/ports/types.ts:60-64` |
| Fetch `Response` | `Fetch` `src/ports/types.ts:71` | `GitHubPort.fetch`, `T3Port.fetch`, `T3Port.app.fetch`, `Env.fetch` |
| `DatabaseSync` handle | `node:sqlite` type re-exported `src/ports/types.ts:6` | `T3Port.openDb`, `StatePort.openDb` (`src/adapters/node.ts:35`, `:41`) |
| Detached child pid, output appended to a log file | `number` | `Env.spawnDetached` `src/ports/types.ts:110-121`, `spawnDetachedProgram` `src/adapters/process.ts:153` |
| Browser clock and fetch | `browserNow`, `browserFetch` | `src/adapters/browser.ts:5,8` (used by 9 `src/page/` files) |
| Lint findings, `file:line:column message`, exit code 1 | text | `scripts/lint-io.ts:272-277` |

## Formats

| Type | Defined | Runtime check |
|---|---|---|
| `GitHubPort`, `GitPort`, `T3Port`, `StatePort`, `Clock`, `Env`, `Ports` | `src/ports/types.ts:75,82,85,97,102,110,123` | compile-time only; the port is a seam, not a boundary that carries data |
| `Program`, `RunOptions`, `GhRunOptions` | `src/ports/types.ts:60,9,69` | none |
| `GitRunner` (`run(args, cwd)`) | `src/producer/common/git.ts:15` | none; wraps `ports().git.run` in `nodeGitRunner` `:66` |
| `.ts` import specifiers | `src/ports/*.ts` and `src/adapters/node.ts:5-6` import `./x.ts`; the rest of `src/` imports `./x.js` | `allowImportingTsExtensions` in `tsconfig` |

`GitPort` (cwd in `RunOptions`) and `GitRunner` (cwd as an argument, own timeout default of 30 s at `src/producer/common/git.ts:22`) both stand for "run git". `rg -l "GitRunner|nodeGitRunner" src` returns 22 files; `rg -l "ports\(\)\.git"` returns 6.

## Depends on, used by

- Imports from: `node:*` builtins, `src/util/errors.ts` (workers). `src/ports/types.ts` imports only `node:sqlite` types.
- Imported by: 122 `src` files import `src/ports/`. `src/adapters/` is imported outside `ports/` by `src/page/*` (9 files, the browser adapter), `packages/agent/src/source/t3-source.ts` and `src/t3/off-thread-get.ts` (the worker programs).
- Port use by `ports().<name>`: `clock` 45 files, `env` 36, `github` 9, `t3` 7, `state` 7, `git` 6.
- A second `adapters` folder exists: `src/github-mirror/adapters/` (`gh-backfill.ts`, `picker-source.ts`, `picker.ts`). The lint exempts only `src/adapters/`, so these files reach I/O through ports.

## Documented

| Doc | Matches code? |
|---|---|
| `reqts/ports-and-adapters.md` (status `live`) | Mostly. Layout lists three files in `src/ports/` and says `src/adapters/` holds "the real implementations"; it does not list `browser.ts`, `process.ts` or the three `t3-*` worker files. Its last paragraphs say the worker readers (`packages/agent/src/source/t3-source.ts`, `src/t3/off-thread-get.ts`) "run their I/O from a string the lint cannot see; #1102 moves them under `src/adapters/`"; the files `src/adapters/t3-http-worker.ts:1-3` and `t3-sqlite-worker.ts:1-3` already state they moved. `rg VITEST src` returns no match, so the replaced branches are gone. |
| `scripts/lint-io.ts:1-5` header | Matches the doc; lists the five banned uses. |
| Port semantics for `Env` (which programs) | The doc names `tailscale`, `claude-swap`, `open`, `osascript`, `defaults`; the port is a generic `run(file, ...)`, so the list is a convention. |

## Clarity

Grade 4.

- `src/ports/types.ts` is 118 lines with one comment per port; each port states its scope in one sentence.
- `src/ports/index.ts:9-14` holds a module-level mutable `installed` set that `ports()` builds on first read; test files replace its fields through `installPorts` in `tests/helpers/install-ports.ts`.
- `src/adapters/node.ts:24-55` builds each real port in 3 to 8 lines and defers every global read to call time, so a test stub of `fetch` or `process.env` still reaches it.
- `Env` mixes four things: environment variables, the home directory, spawning programs and HTTP to every non-GitHub, non-T3 host (`src/ports/types.ts:110-121`).
- `T3Port` mixes HTTP, sqlite files and the desktop app (`open`, devtools fetch) (`:73-83`).
- `src/adapters/t3-http-worker.ts:93` and `t3-sqlite-worker.ts:65` serialise a function to a string with `toString()` for the worker; the code must stay free of closures over module state.
- `.ts` specifiers in `src/ports/` and `node.ts` differ from the `.js` convention used elsewhere.
- `scripts/lint-io.ts` scans only `src/`. `launchd/*.ts`, `hooks/`, `scripts/*.ts` and `relay/src/` are outside the rule.

## Tests

| Test | Boundary or internal |
|---|---|
| `tests/unit/lint-io.test.ts` (4 cases, 108 lines) | Boundary: runs the script over temp trees and reads its output and exit code. Keep. |
| `tests/unit/ports/compose.test.ts` (6 cases) | Unit on composition and override. Keep. |
| `tests/unit/adapters/worker-sources.test.ts` (deleted in #2252) | Checked that the serialised worker source runs. |
| Real adapters `runProgram`, `nodeGitHub`, `nodeEnv`, `nodeState` | `rg "runProgram|nodeGitHub|nodeEnv|nodeClock|adapters/node" tests` finds `tests/integration/raptor-candidates.test.ts`, `tests/helpers/fakes/program.ts` and the lint test. No test asserts `runProgram` timeout, `maxBuffer` or `RunError` shape directly. |
| `tests/helpers/fakes/` (`clock`, `env`, `fault`, `git`, `github`, `program`, `sqlite`, `state`, `store`, `t3`, `t3-fixtures`, `fake-t3`, `world`) | Shared fakes; 13 files, used across the suite. |
| `tests/helpers/test-ports.ts` (77 lines) and `ports-setup.ts` (5 lines) | Installs rejecting ports for every node test file, as the doc describes. |

## Lean-down

| Candidate | Evidence |
|---|---|
| `GitRunner` / `nodeGitRunner` in `src/producer/common/git.ts` | Wraps `ports().git.run`; 22 files import it versus 6 using `ports().git`. Merging needs a signature decision (cwd positional or in options). |
| `installPorts` | Moved to `tests/helpers/install-ports.ts`; `src/ports/index.ts` no longer exports it. |
| `HttpWorkerIo`, `HttpWorkerRequest`, `SqliteWorkerIo`, `HTTP_WORKER_SOURCE`, `SQLITE_WORKER_SOURCE` exports | 0 `src` references outside the file; `*_SOURCE` has 1 test reference. `pnpm lint` (which runs knip) exits clean with them present, so they are not flagged. |
| `src/ports/index.ts` re-export of `createPorts` (`:6`) | 10 test files name `createPorts` (`rg -l createPorts tests`) and 4 import it from `compose` (`rg "from '[^']*compose" tests`); `index.ts` re-exports it, so two paths reach one function. |
| `reqts/ports-and-adapters.md` last two paragraphs | Stale (see Documented). Edit, not delete. |

## Questions for James

- Should `GitRunner` fold into `GitPort`?
- Should the lint also scan `launchd/*.ts`, `hooks/` and `scripts/`?
- Should `Env` split into `Env` (variables, home) and `Net` (fetch to other hosts)?
