# Architecture

Docketship is two small services and a local SQLite database. This page names each part, shows who talks to whom, and lists every call that leaves your machine. For contributors looking for the codebase module map, see `ARCHITECTURE.md` at the repo root or [docs/architecture/README.md](architecture/README.md).

T3 Code is the desktop app where you work with Claude Code threads on a repo. Docketship runs beside it. It reads GitHub issues and pull requests, decides which work needs you, and starts, settles, or messages threads on your behalf.

## The parts

| Part | How many | What it does | Where it lives |
|---|---|---|---|
| Hub | One per install, on an always-on machine | Serves the dashboard and its `/api`, reads GitHub, derives the rows you see, and sends commands to agents | `packages/hub` |
| Agent | One per machine that runs threads | Observes local threads and reports them to the hub, then runs the hub's commands through the configured harness (T3 Code by default, or experimental `--harness claude-code`) | `packages/agent` |
| Relay | Zero or one, optional | A Cloudflare Worker that receives your GitHub App's webhooks and forwards each one to the hub | `relay/` |
| Store | One, behind the hub | Holds the hub's state: rows, launch ledgers, thread records, preferences | SQLite files under `~/.local/state/docketship/` |
| T3 Code | One per machine running T3 threads | Primary harness: owns threads, projects, and worktrees. Docketship talks to the T3 server on the same machine | External app |
| Claude Code | Inside each thread | Executes coding work in isolated git worktrees (launched by T3 Code by default, or directly via experimental `--harness claude-code`) | External CLI |

### Hub

The hub is one Node process. `docketship hub serve` starts it, and `docketship setup` installs it as a launchd service (a systemd user unit on Linux). It listens on `127.0.0.1` (port 8977 by default). On macOS, `setup` publishes that port on your tailnet with `tailscale serve`, giving the dashboard a private HTTPS address. On Linux without Tailscale, `setup` passes `--host 0.0.0.0` so the local LAN can reach the hub.

The hub does four jobs:

- Reads GitHub: the issues, pull requests, and checks of each repo in your registry (`~/.config/docketship/projects.json`).
- Combines those reads with agent thread reports into deterministic rows for the dashboard.
- Serves the web UI and the `/api` routes.
- Sends commands to agents (start a thread, settle one, interrupt one, send a message, answer a question).

The hub makes no direct request to T3 Code. Only the agent talks to the local T3 server. When running on a T3 machine, the hub reads T3's local provider cache (`~/.t3/caches`) so the UI can list available models.

### Agent

The agent is one Node process per machine that runs threads. `docketship setup` installs one beside the hub. `npx docketship join <code>` installs one on another machine using a one-time pairing code from the hub's setup page (valid for 15 minutes).

The agent holds a WebSocket open to the hub's `/agent-link` route and reconnects automatically if the hub restarts. Over that socket it reports live thread state and receives commands. Under the default T3 harness, it opens T3's local SQLite database read-only and sends actions through T3's local HTTP and WebSocket API.

### Relay

The relay is optional. Without it, the hub polls GitHub every 15 minutes (`relay off, backfill every 15 minutes` in startup logs). With it, GitHub sends webhooks to your Cloudflare Worker and the Worker pushes each event to the hub immediately. No hosted relay ships with Docketship; you deploy your own. See [docs/relay.md](relay.md).

### Store

The hub keeps two SQLite files in `~/.local/state/docketship/`:

- **State store (`hub-state.sqlite`):** launch and automation ledgers, start queue, snoozes, thread records, preferences, and usage readings. Configured via `--state-url`, `stateStore.url`, or `DOCKETSHIP_STATE_URL` (`sqlite:<path>` or `memory:` for tests).
- **Hub database (`hub.sqlite`):** the hub's mirror of GitHub issues, pull requests, threads, ledger entries, and derived rows.

See [docs/backup.md](backup.md) for what to copy before moving machines.

### T3 Code

T3 Code runs a local server on each machine. The agent locates it through `~/.t3/userdata/server-runtime.json` and authenticates requests with the local T3 session token minted during `docketship setup`. See [docs/t3-code.md](t3-code.md) for every read and write call.

### Claude Code

Claude Code executes the coding work in each thread. Docketship writes the thread's initial brief, picks the model and permission mode, and tracks messages and questions. Setup also installs the Docketship skill into `~/.claude/skills` and instructions into `~/.claude/CLAUDE.md`.

## Connections

```
                         GitHub
                  (issues, PRs, checks)
                     ^            |
        HTTPS reads  |            | webhooks (only if you run a relay)
        and writes   |            v
                     |     Cloudflare Worker (relay, optional)
                     |            |
                     |            | event stream
                     |            v
  your browser or  +-----------------------------+
  T3's Browser  -->|  hub  (one always-on host)  |--> hub-state.sqlite
  panel   HTTPS    |  dashboard + /api           |    hub.sqlite
  (tailnet only)   +-----------------------------+
                          ^                ^
                          | /agent-link    | /agent-link
                          | WebSocket      | WebSocket
                   +------+-----+   +------+-----+
                   |  agent     |   |  agent     |   one per worker machine
                   +------+-----+   +------+-----+
                          |
        read-only SQLite  |  HTTP + WebSocket API
        of T3's database  v
                   +-----------------+
                   |  T3 Code server |--> Claude Code (inside each thread)
                   +-----------------+
```

On the hub's own machine, the agent reaches the hub at `http://127.0.0.1:8977`. Agents on joined machines connect to the hub URL encoded in the pairing code.

## Outbound calls

Each row below is an outbound network call made by Docketship and the condition that enables it. Local loopback calls to T3 and agent WebSockets over your tailnet stay inside your own network.

| Destination | What is sent | When |
|---|---|---|
| GitHub API (`api.github.com`) | Reads of issues, pull requests, and checks; writes from row buttons (Merge, Close, labels, comments) | Always. Reads use your optional GitHub App's installation token when configured, or fall back to 15-minute `gh` polling. Writes run through your signed-in `gh` login. |
| GitHub (`github.com`) over git | `git clone` of a repo that has no local checkout on that machine | When an agent launches a thread for a repo without a local checkout. |
| GitHub sign-in (`github.com/login`) | Device-flow sign-in and token refresh for the relay session | Only after you run `docketship hub relay-login`. |
| Your relay | Sign-in request and WebSocket carrying webhook events | Only when `config.json` has a `relay` block and a relay session exists. |
| Sentry | Browser errors and warnings relayed through `/sentry-tunnel` | Only when `DOCKETSHIP_SENTRY_DSN` is set. Published packages ship with Sentry off. |
| T3 Connect (`relay.t3.codes`) | Lookup of remote environments linked to your T3 Connect account | Only when `docketship explain` runs with a `t3Connect` block configured. |
| npm registry | `npm install -g docketship@latest` | Only when you run `docketship update`. |
| TypeSafe (`api.typesafe.ai`) | Story title and body for optional model-tier classification | Only when `TYPESAFE_API_KEY` is set. |
| OpenRouter (`openrouter.ai`) | Credit balance check and public model price list | Only when `OPENROUTER_API_KEY` is set for OpenRouter overflow routing. |

Claude Code talks to Anthropic directly, and threads run `git` and `gh` as you. Docketship does not proxy those calls.

See [docs/security.md](security.md) for network, sign-in, and route credentials, and [docs/configuration.md](configuration.md) for every config key and environment variable.

## Contributor architecture docs

See `ARCHITECTURE.md` at the repo root for the one-page layering overview, and [docs/architecture/README.md](architecture/README.md) for the detailed module map, topology, state machines, and T3 boundary inventory.
