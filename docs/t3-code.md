# T3 Code and Docketship

T3 Code is the desktop app where you open Claude Code threads on a repo, and Docketship is designed to run directly beside it (starting, settling, and messaging threads automatically). The agent layer also sits behind a pluggable `SessionHarness` interface with an early experimental `--harness claude-code` adapter for standalone Claude Code. This page lists which T3 Code builds Docketship accepts, every call the agent makes to T3, and what happens when T3 is unavailable.

## Supported builds

Docketship supports **T3 Code 0.0.44 or newer, orchestration protocol 2**. At runtime the agent checks the orchestration protocol version that T3 reports at `/.well-known/t3/environment` (expecting protocol `2`), and `docketship doctor` compares both the app version and T3's SQLite schema against the supported range.

A nightly workflow (`.github/workflows/contract-nightly.yml`) builds T3 Code and runs the contract test suite (`tests/contract/`) against it to detect protocol or schema drift early.

Docketship reads T3 Code's local database (`~/.t3/userdata/statev2.sqlite`, or the path in `T3_STATE_DB`) and its local HTTP/WebSocket API. Because neither is a versioned public API, a T3 Code update can change them. `docketship doctor` checks both and prints one line each:

```
ok t3 0.1.8, protocol 2 (supported: T3 Code 0.0.44 or newer, orchestration protocol 2)
ok t3-database 8 tables, 33 columns
```

When T3 Code reports another protocol or its database lacks a table or column Docketship reads, the line starts with `fail`, names the missing piece, and ends with `fix:`.

## Reads from T3

Only the local agent talks to the T3 server; the hub never calls T3 directly. These reads change nothing in T3.

| Read | How |
|---|---|
| T3's address | `~/.t3/userdata/server-runtime.json`, written by T3 at startup (ignored if its PID is no longer alive) |
| Server identity and protocol | `GET /.well-known/t3/environment` |
| Threads, runs, messages, and open questions | `~/.t3/userdata/statev2.sqlite` (`T3_STATE_DB` overrides the path), opened read-only |
| Project list before launch | `GET /api/orchestration/shell` with `x-t3-orchestration-protocol: 2` |
| One thread's questions and messages | `GET /api/orchestration/threads/<id>` |
| Scheduled check-backs | RPC `scheduledTasks.list`, with a read-only database fallback |
| CPU and memory of the host | RPC `server.getHostResources` |
| Provider accounts and usage limits | RPC `server.getConfig` (Docketship never calls `server.refreshProviders`) |
| Model lists | Local files under `~/.t3/caches/` |
| T3's theme | Root theme id read over T3's DevTools port when open |

T3's database is always opened read-only (`readOnly: true`); Docketship never writes to `statev2.sqlite`.

## Changes in T3

The agent mutates T3 only when the hub sends a command.

| Action | T3 call | Effect in T3 |
|---|---|---|
| Start | RPC `orchestration.launchThread` | Creates a thread and sends its initial brief on a new worktree and branch |
| Start in a new project | `POST /api/projects/mutate` (`project.create`) | Registers the repo checkout as a T3 project if missing |
| Settle | `thread.settle` | Marks a thread settled (skips pinned threads and threads marked "Do not settle") |
| Cancel queued message and settle | `queued-run.cancel`, `thread.settle` | Cancels a queued run that blocks settling and retries once |
| Archive | `thread.archive` | Removes a quiet settled thread from T3's sidebar when `archiveQuietThreads` is enabled |
| Message | `message.dispatch` | Queues a follow-up message after the active run |
| Answer | `runtime-request.respond` (or `message.dispatch`) | Answers an open question from the thread |
| Dismiss question | `thread.user-input.dismiss` | Closes an open question so later messages can run |
| Interrupt | `run.interrupt` (`holdQueue: true`) | Stops the active run and holds its queue |
| Stop wakes | `scheduledTasks.delete`, `thread.pull-request.watch` | Clears scheduled check-backs and stops T3 from watching the PR |
| Delete | `thread.delete` | Deletes a thread |
| Retire | `thread.settle` | Settles a thread whose worktree directory is gone |
| Open | macOS `open -a "T3 Code (Nightly)" t3code://threads/<env>/<thread>` | Brings the thread to the front in T3 (`T3_APP_NAME` overrides the app name) |
| Match T3's theme | RPC `orchestration.launchThread` | Starts and settles a one-shot helper thread to report T3's theme to the hub |

Two actions also touch disk beside T3: **Start** creates a git worktree under `<checkout>/.worktrees/` before launching the thread (and removes it if project registration fails), and **Restore** recreates a missing worktree.

## The T3 token

Every request to the local T3 server carries a T3 session token. `docketship setup` mints it with the T3 CLI:

```bash
t3 auth session issue --ttl 90d --label docketship --json
```

The token lives for 90 days (`docketship join` mints one for each additional machine). Setup writes it to `DOCKETSHIP_TOKEN` in `~/.config/docketship/env` (mode `0600`) when missing.

The token authorizes T3 API calls on that machine, so keep `~/.config/docketship/env` private. Run `t3 auth session revoke <session id>` to revoke a token at any time.

## Threads in T3

A thread started by Docketship behaves like a thread you started by hand:

- It sits in the T3 project for that repo's checkout (if no local checkout exists, the agent clones the repo under `~/.local/state/docketship/clones/`).
- It runs in its own git worktree under `<checkout>/.worktrees/` on a `story/...` branch.
- Its first message is the markdown brief built from the story, repo policy, and rules, using the model and permission mode configured under `default` in `config.json`.
- Settling marks the thread settled in T3; enabling `archiveQuietThreads` in `config.json` also archives quiet settled threads automatically.

Threads you start yourself in T3 are also reported to the hub while in T3's recent window, so you can see total machine slot usage in one place.

To work directly in a thread, open the hub URL in T3's Browser panel (or any tailnet browser) and press **Open** or **Discuss in T3**.

## Failure states

| Situation | What happens |
|---|---|
| `t3` is missing during `docketship setup` | Setup prints install instructions for `https://t3.codes` and exits before writing any files (unless `--harness claude-code` or `--hub-only` is passed). |
| T3 is not running when a command arrives | The command fails with `no T3 is running on this machine` or `T3 unreachable`. |
| T3's database cannot be read | The agent logs the error and skips that snapshot while keeping the process alive. |
| No agent is connected to the hub | The dashboard shows a banner that no machine's agent is connected and thread states are stale. |
| One previously connected agent disconnects | The dashboard flags that machine as unreachable and marks its rows stale. |
| T3 reports an unsupported protocol version or unexpected schema | Calls fail with the protocol mismatch or endpoint path in the agent log (`~/Library/Logs/docketship/` on macOS). |

Because the agent reads thread state from T3's database file, closing the T3 app does not stop state reporting as long as the database is readable; sending new commands requires T3 to be running.

To recover, start T3 Code, update Docketship (`docketship update`), or install a T3 Code build speaking orchestration protocol 2. See [docs/architecture.md](architecture.md) for how the hub, agent, and T3 connect, and [docs/security.md](security.md) for credential scopes.
