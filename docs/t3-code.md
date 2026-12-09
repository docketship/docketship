# T3 Code and docketship

T3 Code is the desktop app where you open Claude Code threads on a repo, and docketship is a service that watches your GitHub issues and starts, settles or messages those threads for you. This page lists which T3 Code builds docketship accepts, every call docketship makes to T3, which calls only read and which change a thread, and what you see when T3 is down.

## Supported builds

docketship supports **T3 Code 0.0.44 or newer, orchestration protocol 2**. The range lives in one constant, `SUPPORTED_T3` in `src/t3/supported.ts`; `docketship doctor` and this page both read it. At run time the client checks one number: the orchestration protocol version that T3 reports at `/.well-known/t3/environment`. The code expects protocol 2 (`EXPECTED_PROTOCOL_VERSION = 2`, `src/t3/client.ts:11`). `docketship doctor` also compares the app version that T3 reports with the minimum. A reply with no protocol field (an older server may omit it) fails docketship's schema, and the agent logs `agent: T3 environment id unavailable (T3 /.well-known/t3/environment returned an unexpected shape: ...)` (`src/t3/client.ts:162`, `packages/agent/src/t3-live.ts:43`).

The newest build with a recorded check is in `tests/fixtures/t3-contract/responses.json`. That fixture was captured from T3 Code commit `337c5858c33bc7f8f6dfd391a2c279fa0f7e4d17`, which reported `serverVersion` `0.1.8-nightly.20261105.4218` and `orchestrationProtocolVersion` 2 (lines 2 to 8). A nightly workflow, `.github/workflows/contract-nightly.yml`, builds that pinned commit and runs the contract tests (`tests/contract/`) against it every day at 03:30 UTC. The contract test needs a T3 server to talk to, so this guide did not run it.

docketship reads T3 Code's own database (`~/.t3/userdata/statev2.sqlite`, or the path in `T3_STATE_DB`) and its local HTTP API, and neither is a published interface. A T3 Code update can change them. `docketship doctor` checks both and prints one line each:

```
ok t3 0.1.8, protocol 2 (supported: T3 Code 0.0.44 or newer, orchestration protocol 2)
ok t3-database 8 tables, 33 columns
```

When T3 Code reports another protocol, or its database lacks a table or column that docketship reads, the line starts with `fail`, names the supported range and the missing piece (`orchestration_v2_projection_runs.requested_at`), and ends with `fix:`.

A T3 build other than that one has no recorded check. If a reply stops matching what docketship expects, the call fails with a message that names the path (see "Failure states").

## Reads from T3

The agent is the only part of docketship that talks to the T3 server (`packages/agent/src/t3-live.ts:40`). The hub makes no request to it. These reads change nothing in T3.

| Read | How | Source |
|---|---|---|
| T3's address | The file `~/.t3/userdata/server-runtime.json`, which T3 writes at start. The agent ignores it when its process id is no longer alive | `src/t3/runtime-url.ts:7` |
| Server identity and protocol | `GET /.well-known/t3/environment` | `src/t3/client.ts:167` |
| Threads, their runs, messages and open questions | T3's own database, `~/.t3/userdata/statev2.sqlite` (`T3_STATE_DB` overrides the path), opened read-only | `src/t3/db.ts:24`, `src/adapters/t3-sqlite-worker.ts:36` |
| Project list, before a launch | `GET /api/orchestration/shell` with the header `x-t3-orchestration-protocol: 2` | `src/t3/client.ts:174` |
| One thread's questions and messages | `GET /api/orchestration/threads/<id>` | `src/t3/client.ts:176` |
| Whether a message arrived | The same path, reading message ids | `src/t3/client.ts:178` |
| Scheduled check-backs | RPC `scheduledTasks.list`, with a read-only database fallback | `src/t3/rpc.ts:650`, `src/t3/scheduled-tasks-db.ts:9` |
| CPU and memory of the Mac | RPC `server.getHostResources` | `src/t3/rpc.ts:212` |
| Provider accounts and usage limits | RPC `server.getConfig` (docketship never sends `server.refreshProviders`) | `src/t3/rpc.ts:246` |
| Model lists | Files under `~/.t3/caches/`, read by the hub on its own Mac | `src/t3/provider-cache.ts:11` |
| T3's theme | The theme id on the root element of T3's main window, read over T3's DevTools port when that port is open | `src/t3/read-theme.ts:7` |

The thread database is read, never written: every opener passes `readOnly: true`, and a `grep` for `INSERT `, `UPDATE ` and `DELETE FROM` under `src/t3` and `packages/agent/src/source` finds no match.

## Changes in T3

The agent changes T3 only when the hub sends it a command. Each command below maps to one T3 call.

| Action | T3 call | Effect in T3 | Source |
|---|---|---|---|
| Start | RPC `orchestration.launchThread` | Creates a thread and sends its first message (the brief), on a new worktree and branch | `packages/agent/src/commands.ts:333`, `src/t3/rpc.ts:170` |
| Start in a new project | `POST /api/projects/mutate` with `project.create` | Registers the repo's checkout as a T3 project when T3 has none for it | `packages/agent/src/commands.ts:295`, `src/t3/client.ts:198` |
| Settle | `thread.settle` | Marks the thread settled (done). The agent first checks that the thread is not pinned and not marked "Do not settle" | `packages/agent/src/commands.ts:316` |
| Cancel a queued message, then settle again | `queued-run.cancel`, `thread.settle` | T3 refuses to settle a thread that has a queued message, so the agent cancels the queue and retries once | `packages/agent/src/commands.ts:407` |
| Archive | `thread.archive` | Removes a quiet settled thread from T3's project list. Runs only when `archiveQuietThreads` is `true` in `config.json` | `packages/agent/src/commands.ts:334`, `src/t3/rpc.ts:419` |
| Message | `message.dispatch` | Queues a user message after the active run | `packages/agent/src/commands.ts:309`, `src/t3/rpc.ts:434` |
| Answer | `runtime-request.respond`, or `message.dispatch` when no question is open | Answers a question the thread asked | `packages/agent/src/commands.ts:287` |
| Dismiss a question | `thread.user-input.dismiss` | Closes one open question so later messages can run | `packages/agent/src/commands.ts:356` |
| Interrupt | `run.interrupt` with `holdQueue: true` | Stops the thread's active run and holds its queue | `packages/agent/src/commands.ts:347`, `src/t3/rpc.ts:450` |
| Stop wakes | `scheduledTasks.delete`, `thread.pull-request.watch` with `watching: false` | Deletes the thread's scheduled check-backs (tasks an agent created that are not webhooks; #4458) and stops T3 watching its pull requests | `packages/agent/src/commands.ts:494` |
| Delete | `thread.delete` | Deletes a thread | `packages/agent/src/commands.ts:343` |
| Retire | `thread.settle` | Settles a thread whose worktree folder is gone | `packages/agent/src/commands.ts:420` |
| Open | The macOS command `open -a "T3 Code (Nightly)" t3code://threads/<environment>/<thread>` | Brings the thread to the front in the T3 app. `T3_APP_NAME` names another build | `src/t3/open-thread.ts:5`, `:19` |
| Match T3's theme | RPC `orchestration.launchThread` in T3's "No project" project | Starts one thread, "Picker theme setup", that reports T3's theme to the hub and is then settled | `src/host/theme-setup.ts:170` |

The Open action runs a macOS command. It sends nothing to the T3 server. The default app name is `T3 Code (Nightly)`; if you run another T3 Code build, set `T3_APP_NAME` in the environment of the agent service to that build's name.

Two actions touch your disk beside T3. Start creates a git worktree under `<checkout>/.worktrees/` before it creates the thread, and removes that worktree if registering the T3 project then fails (`packages/agent/src/commands.ts:233`, `:302`, `src/launch/worktree.ts:51`). Restore re-creates the worktree of a thread whose folder was deleted (`packages/agent/src/commands.ts:413`).

## The T3 token

Every request to the T3 server carries a bearer token, the T3 session token. `docketship setup` mints it with the T3 CLI:

```bash
t3 auth session issue --ttl 90d --label docketship --json
```

The token lives for 90 days (`src/adapters/join-live.ts:77`). `docketship join` mints one for each extra Mac with the label `docketship-agent`. Setup writes the token to `DOCKETSHIP_TOKEN` in `~/.config/docketship/env`, a file with mode `0600` (`src/adapters/join-live.ts:63`, `src/onboard/setup.ts:186`). Setup mints a new token only when that variable is missing from the file (`src/onboard/setup.ts:166`). An agent that starts with no `DOCKETSHIP_TOKEN` stops with `DOCKETSHIP_TOKEN is not set (the T3 session token the bridge uses)` (`packages/agent/src/t3-live.ts:42`).

The token authorizes whatever a T3 session can do on that Mac. Keep `~/.config/docketship/env` private. `t3 auth session revoke <session id>` revokes a session, as `docketship join` does when a pairing code is refused (`src/onboard/join.ts:57`).

## Threads in T3

A thread started by docketship looks like a thread you started by hand:

- It sits in the T3 project whose workspace root is the repo's checkout on that Mac. When the registry on that Mac has no checkout, the agent clones the repo under `<state dir>/clones/` first (`packages/agent/src/commands.ts:230`).
- It runs on its own worktree under `<checkout>/.worktrees/`, on a new branch.
- Its first message is the brief, a markdown document built from the story. The model and the permission mode come from `default` in `config.json`. `docketship setup` writes the permission mode `approval-required` and the model `claude-sonnet-5` on provider instance `claudeAgent` (`src/onboard/steps.ts:111`).
- Settling a thread sets T3's settled mark on it. The thread stays in T3's list unless `archiveQuietThreads` is on.

Threads you start in T3 yourself also reach the hub, because the agent reports every thread of that Mac that T3 holds in its recent window.

To work with a thread, open the hub page from T3's Browser panel, or from any browser on your tailnet. The page's Open action brings the thread to the front in T3.

## Failure states

| Situation | What happens | Source |
|---|---|---|
| The `t3` command is missing when you run `docketship setup` | Setup prints `T3 Code is not installed, or its t3 command is not on PATH. Install T3 Code from https://t3.codes, then open a new terminal.` and exits before it writes a file | `src/onboard/preflight.ts:42` |
| T3 does not answer at the configured address during `docketship init` or on the setup page | The "This machine" step reports `T3 Code did not answer at <url>; start T3 Code, or run docketship init --t3-url <url>` | `src/onboard/steps.ts:74` |
| T3 is not running when a command arrives | The command fails with `no T3 is running on this machine (no live ~/.t3/userdata/server-runtime.json)` or `T3 unreachable at <origin>` | `packages/agent/src/t3-live.ts:35`, `src/t3/client.ts:142` |
| T3's database cannot be read | The agent logs the error and sends no snapshot, so rows from that Mac stop updating. The agent keeps running | `packages/agent/src/agent.ts:222` |
| No agent has reported, or every reporting agent is disconnected | The page shows `No machine's agent is connected to the hub, so thread states and launches are stale. Start docketship agent on a machine.` | `packages/hub/src/health-service.ts:81`, `src/page/app.tsx:82` |
| One agent that reported earlier is disconnected | The page shows `<machine>: T3 does not answer, its rows may be stale` | `packages/hub/src/health-service.ts:78`, `src/page/app.tsx:122` |
| T3 answers with another protocol number, during "Match T3" | The launch fails with `T3 server speaks orchestration protocol <n>; this bridge speaks 2. Update docketship or pin T3 to a matching release.` | `src/t3/errors.ts:33`, `src/host/theme-setup.ts:170` |
| A T3 reply does not match docketship's schema | The call fails with `T3 <path> returned an unexpected shape` | `src/t3/client.ts:162` |

The agent reads thread state from T3's database file, so a T3 app that is closed but whose database is intact does not stop the agent's reports. Commands need the T3 server and fail while it is down.

The hub keeps the `health` message that an agent sends when its T3 read fails only to hold the cause-cleared retry of a `t3-unreachable` launch (`packages/hub/src/agent-link.ts:661-666`, docketship#5307), so a T3 problem on a Mac whose agent stays connected produces no banner. The agent writes the failure to its log. On macOS the agent's log files are under `~/Library/Logs/docketship/` (`src/onboard/agent-service.ts:37`).

To restore normal operation, start T3 Code, update docketship to a release that supports your T3 build (`docketship update`), or install a T3 Code build whose protocol number is 2. See [docs/architecture.md](architecture.md) for how the agent, the hub and T3 connect, and [docs/security.md](security.md) for what the T3 token allows.
