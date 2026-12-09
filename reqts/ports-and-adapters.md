# Ports and adapters (#1069)

Status: live

Production code reaches GitHub, git, T3, its own stored state, the clock and the environment only through six port interfaces. Tests replace a port with a fake; production builds the real ones in one place.

## Layout

- `src/ports/types.ts`: the six interfaces (`GitHubPort`, `GitPort`, `T3Port`, `StatePort`, `Clock`, `Env`) and `Ports`, the record of all six.
- `src/ports/compose.ts`: `createPorts(overrides?)`, the one composition root. It builds the real adapters and lays any override over them.
- `src/ports/index.ts`: `ports()` returns the installed ports (`createPorts()` on first use); `installPorts(next)` replaces them and returns the previous set.
- `src/adapters/`: the real implementations. Only files under `src/adapters/` may use `process.env`, `Date.now()`, a zero-argument `new Date()`, `node:child_process`, `node:sqlite` (a value import) or the global `fetch`.

## Ports

| Port | Covers |
|---|---|
| `GitHubPort` | `gh <args>` (async and sync) and HTTP to GitHub, the relay and smee. |
| `GitPort` | `git <args>` (async and sync). |
| `T3Port` | HTTP to a T3 server, T3's sqlite (`openDb`), and the T3 desktop app (`app.open`, `app.devtools`). |
| `StatePort` | docketship's own sqlite files (`picker.db`, the ledger). |
| `Clock` | `now()` in epoch milliseconds and `setTimeout`. |
| `Env` | environment variables, the home directory, other local programs (`tailscale`, `claude-swap`, `open`, `osascript`, `defaults`) and HTTP to every other host. |

## One seam for `gh`

Code that runs `gh` takes a `GitHubPort`, or a `Pick` of it (`Pick<GitHubPort, 'run'>` async, `Pick<GitHubPort, 'runSync'>` sync). A call returns `{ stdout, stderr }`; a failure throws a `RunError`. No other function type stands for "run gh" (#1410 deleted `RunGh`, `RunGhAsync`, both `GhRunner` types and `GhRunnerAsync`). Two options ride on the call:

- `cwd`, `timeoutMs`, `maxBuffer` and `env` are `RunOptions`.
- `repo` (`GhRunOptions`) names the `owner/name` a read is about. `ghPort` (`src/producer/issue-graph/fetch.ts`) runs `ports().github` under that repo's GitHub App installation token when the bridge holds a token broker, and throws a `GhError` carrying gh's stderr. `withAppReads` fills `repo` from the argv of a read; `withCostLog` logs a GraphQL call's cost. Other ports ignore `repo`.

Tests pass `fakeGitHub({ run })` (`tests/helpers/fakes/github.ts`).

## Lint rule

`pnpm lint` runs `scripts/lint-io.ts`. The script parses every `.ts` and `.tsx` file under `src/` with `oxc-parser` and fails, naming `file:line`, on:

- a `process.env` member read;
- a `Date.now()` call or a `new Date()` with no arguments (`new Date(value)` parses a value and does no I/O);
- a value import or `require` of `child_process`, `node:child_process` or `node:sqlite` (`import type` is allowed);
- a read of the global `fetch` (a parameter or variable named `fetch` is a local binding and is allowed).

Files under `src/adapters/` are exempt from those four. CI runs `pnpm lint` in the typecheck job.

A fifth rule (docketship#3131) covers every file under `src/` (adapters included) and `packages/<name>/src/`, and the four above do not apply under `packages/`. It fails on a statement that drops the promise a `.finally()` returns: `void p.finally(f)` and a bare `p.finally(f)`, with parentheses and `?.` looked through. That promise rejects again when `p` rejects, and Node exits on a rejection nobody handles. A `.finally()` whose result is returned, awaited, assigned or followed by `.catch` passes, and so does `void p.then(onValue)`. The fix at a dropped site is `p.then(done, done)`, which runs `done` after either outcome and returns a promise that never rejects (if `done` itself does not throw), or a final `.catch` that warns.

## Test harness

`tests/helpers/ports-setup.ts` runs before every node test file and installs `testPorts()` (`tests/helpers/test-ports.ts`):

- `gh`, other local programs and the T3 desktop app (`open`, its debug port) reject.
- GitHub and other hosts' HTTP reach only a loopback address (the fake servers tests start) or a global `fetch` the test stubbed; a request that would leave the machine rejects.
- `Env` hides the shared store URL and the OpenRouter and TypeSafe keys, and its home directory is empty.
- git, T3 HTTP, sqlite, the clock and the other environment variables stay real.

This replaces the `process.env.VITEST` branches in src/server.ts (deleted in #2368) and `src/model-select/select.ts`. `startServer` runs the automation only when its caller passes `automation`; the CLI and `pnpm dev` pass `{}`. A test that exercises a real program (a fake `gh` on `PATH`) installs `createPorts()` itself.

The worker-thread T3 readers (`packages/agent/src/source/t3-source.ts`, `src/t3/off-thread-get.ts`) run their I/O from a string the lint cannot see; #1102 moves them under `src/adapters/`.

## Won't

- Splitting `app.ts` and `server.ts` into modules (review item 11).
- The per-port fakes with fault injection and the world-state matrix test (#1070).
