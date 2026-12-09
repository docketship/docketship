# agent: the process on each machine that reports its T3 threads to the hub and runs the hub's thread commands against the local T3

Paths: `packages/agent/` (`src/`)
Size: 2,895 source lines in 23 files under `packages/agent/src/`. 49 files under `tests/unit` (15) and `tests/integration` (34) name `packages/agent` or `@docketship/agent`.

One agent runs per machine (Studio, Macbook). It dials the hub ([hub.md](hub.md)) and never serves HTTP. `docketship agent run --hub <url> [--harness t3|claude-code] [--sweeps]` starts it (`packages/agent/src/cli.ts:10`), and the launchd job `com.docketship.docketship-agent` runs that command (`launchd/com.docketship.docketship-agent.plist.template`). It needs `DOCKETSHIP_HUB_TOKEN` (the hub's bearer) and, for the `t3` harness, `DOCKETSHIP_TOKEN` (T3's). With `--harness claude-code` the agent holds no T3 (`packages/agent/src/claude-live.ts`): it needs no T3 token, runs sessions through the harness, and serves the `check`, `check-abort`, `verify`, `worktree-clear`, `worktree-dirty`, `worktrees-dirty`, `journey-run` and `machine` commands through the T3 command table over a client whose calls fail `invalid`.

## Inputs

| Input | Format | Entry point |
|---|---|---|
| Hub commands over the `/agent-link` WebSocket: `launch`, `message`, `answer`, `settle`, `interrupt`, `delete`, `open`, `restore` and the other `HubToAgentSchema` kinds | `HubToAgentSchema` (zod, discriminated on `kind`) | `packages/contracts/src/index.ts:379`, `packages/agent/src/agent.ts` |
| T3 threads, runs and open questions | T3 WebSocket RPC and T3's SQLite file, read-only | `packages/agent/src/reader.ts:70`, `packages/agent/src/t3-live.ts`, `packages/agent/src/ws-socket.ts` |
| The registry's GitHub repos | `projects.json` read through `RegistryProject` | `packages/agent/src/local-sync.ts` (`registryRepos`) |
| This machine's launch ledger (launches, adopted threads, snoozes, automation) | `picker.db` opened read-only; the agent writes nothing there | `packages/agent/src/local-sync.ts:20` (`createLedgerReader`) |
| Tailnet addresses and the host's appearance | OS calls | `packages/agent/src/tailnet-addresses.ts`, `packages/agent/src/machine-ops.ts` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| `hello`, `registry`, `snapshot`, `snapshot-part`, `changes`, `health` and `reply` messages to the hub | `AgentToHubSchema` | `packages/contracts/src/index.ts:378`, `packages/agent/src/agent.ts` |
| T3 commands: start a thread in a new worktree, send a message, answer a question, settle, interrupt, delete | T3 RPC through `T3Commands`; a failure throws `CommandError` | `packages/agent/src/commands.ts:225` (`createT3Commands`) |
| Machine operations: T3's theme, the Mac's appearance, Tailscale access, the setup logic, and (#3321) a probe reading of T3, load and free memory | `MachineOp` bodies from `packages/contracts` | `packages/agent/src/machine-ops.ts:51` (`createMachineOps`) |
| Worktree sweeps every 10 minutes (`--sweeps`): remove a clean worktree of a finished story, and a stale `done-check-*` scratch worktree | `git` through `GitRunner` | `packages/agent/src/sweeps.ts` (`startAgentSweeps`, `WORKTREE_SWEEP_EVERY_MS`) |
| A clone of each registry repo that has no local checkout, under `clonesDir` | `git clone` | `packages/agent/src/launch-prep.ts` |
| With `--harness claude-code` (docketship#5573): the session commands (`launch`, `message`, `answer`, `settle`, `interrupt`, `stop-wakes`, `open`) run through `SessionHarness` as `claude -p` processes, and `SessionHarness.observe()` is reported as the link's threads; no T3 client, database or `DOCKETSHIP_TOKEN` is used | `HarnessAgent` (`commands`, `reader`) | `packages/agent/src/harness-agent.ts` (`createHarnessAgent`), `packages/agent/src/claude-code-backend.ts` |

## Formats

- Every message in either direction is one `packages/contracts` schema, so the hub and the agent cannot disagree on a field.
- `mapThread` turns a T3 thread into the `ThreadDescriptor` the agent reports (`packages/agent/src/thread-map.ts`).
- Each agent process draws a new `bootId`, and `hello` carries it with the machine id, the agent version, the T3 environment id and `lastSeq` (`packages/contracts/src/index.ts:124-131`).

## Depends on, used by

- Imports from: `packages/contracts`, `src/t3/` (23 import lines), `src/producer/` (11), `src/core/` (11), `src/util/` (5), `src/ports/` (5), `src/config/registry.ts` (4), `ws`.
- Imported by: the `docketship agent` subcommand (`src/cli/commands.ts:251`).

## Documented

- `docs/contributing/maintainer-runbook.md` describes the agent's role next to the hub's.
- [t3-boundary.md](../t3-boundary.md) lists the 28 T3 calls; the agent makes the thread commands (start, message, answer, settle, interrupt, delete) through `createT3Commands` in `packages/agent/src/commands.ts`.
- `docs/architecture/openapi/` has no agent file, because the agent serves no HTTP. `packages/contracts/asyncapi.yaml` describes its WebSocket messages.

## Clarity

Grade 4. Each file holds one job (reader, commands, sweeps, machine ops, ledger source), and the messages are typed in one package. Several comments in `sweeps.ts`, `machine-ops.ts` and `commands.ts` still use the old word bridge for code the agent took over.

## Tests

- `tests/integration/agent/` drives the agent's commands and thread reads (for example `launch-clone.test.ts`, `settle-queue.test.ts`, `stop-wakes.test.ts`); 34 files under `tests/integration` name the package.
- `tests/unit` holds 15 files that name the package (for example `tailnet-addresses.test.ts`, `open-thread.test.ts`).

## Lean-down

None named here.

## Questions for James

None.
