# Architecture

Docketship is two small services and a database. This page names each part, shows who talks to whom, and lists every call that leaves your machine. It is a tour for people who install and run docketship; the module map for people who change it is in [docs/architecture/README.md](architecture/README.md).

T3 Code is the desktop app where you work with Claude Code threads on a repo. Docketship runs beside it. It reads GitHub issues and pull requests, decides which work needs you, and starts, settles or messages T3 threads on your behalf.

## The parts

| Part | How many | What it does | Where it lives |
|---|---|---|---|
| Hub | One per install, on a Mac that stays on | Serves the review page and its `/api`, reads GitHub, derives the rows you see, and sends commands to agents | `packages/hub` |
| Agent | One per Mac that runs threads | Reads that Mac's T3 threads and reports them to the hub, then runs the hub's commands against the local T3 | `packages/agent` |
| Relay | Zero or one, optional | A Cloudflare Worker that receives your GitHub App's webhooks and pushes each one to the hub | `relay/` |
| Store | One, behind the hub | Holds the hub's state: rows, launch ledgers, thread records, preferences | SQLite files under the state directory |
| T3 Code | One per Mac that runs threads | Owns the threads, projects and worktrees. Docketship talks to the T3 server on the same Mac | not part of docketship |
| Claude Code | Inside T3 | Does the work in each thread. T3 starts it; docketship never runs it for a thread | not part of docketship |

### Hub

The hub is one Node process. `docketship hub serve` starts it, and `docketship setup` installs it as a launchd service (a systemd unit on Linux). It listens on `127.0.0.1` (port 8977 by default, `packages/hub/src/cli.ts:122`). `setup` offers to publish that port on your tailnet with `tailscale serve`, which gives the page an HTTPS address that only your tailnet reaches. On Linux without Tailscale, `setup` passes `--host 0.0.0.0` instead, so the LAN reaches the hub (#5177).

The hub does four jobs:

- It reads GitHub: the issues, pull requests and checks of each repo in your registry (the list of repos docketship watches, `projects.json`).
- It turns those reads and the agents' thread reports into rows, the cards on the review page.
- It serves the page and the `/api` the page calls.
- It sends commands to agents (start a thread, settle one, interrupt one, send a message, answer a question).

The hub makes no request to the T3 server. Production code creates a T3 client only inside the agent (`packages/agent/src/t3-live.ts:40`). The hub does read the provider cache files that T3 writes under `~/.t3/caches` on its own Mac, to list the models a launch can choose (`src/t3/provider-cache.ts:11`).

### Agent

The agent is one Node process per Mac that runs T3 threads. `docketship setup` installs one beside the hub. `npx docketship join <code>` installs one on another Mac, using a pairing code from the hub's setup page that expires after 15 minutes (`packages/hub/src/pairing.ts:7`).

The agent holds a WebSocket open to the hub's `/agent-link` route (`packages/hub/src/openapi-routes.ts:177`) and reconnects when the hub is unreachable (`packages/agent/src/ws-socket.ts:4`). Over that socket it sends a snapshot of the Mac's T3 threads and then each change, and it receives commands. It reads thread state from T3's own database, opened read-only (`src/t3/db.ts:24`), and acts on T3 through T3's HTTP and WebSocket API.

### Relay

The relay is optional. Without it, the hub reads GitHub every 15 minutes, and the hub logs `relay off, backfill every 15 minutes` at start (`packages/hub/src/serve-live.ts:494`). With it, GitHub sends each webhook to your Worker, and the Worker pushes the event to the hub at once. No relay ships with docketship; you deploy your own. [docs/relay.md](relay.md) has the steps.

### Store

The hub keeps two kinds of state:

- The state store. The hub reads its URL from the `--state-url` flag first, then the `stateStore.url` key in `config.json`, then `DOCKETSHIP_STATE_URL` (`packages/hub/src/serve-live.ts:350`). `docketship setup` writes `DOCKETSHIP_STATE_URL=sqlite:~/.local/state/docketship/hub-state.sqlite` into the env file (`src/adapters/setup-live.ts:94`), so a default install holds its state in one sqlite file. The URL scheme picks the backend: `sqlite:` or `memory:`; any other scheme throws (`src/state/open-state-store.ts:7`).
- The hub database, `hub.sqlite` in the state directory (`packages/hub/src/serve-live.ts:430`). It holds the hub's copy of issues, pull requests, threads, ledger entries and rows.

[docs/backup.md](backup.md) lists what to copy before you move the hub.

### T3 Code

T3 Code runs a local server on each Mac. The agent finds it through `~/.t3/userdata/server-runtime.json`, which T3 writes at start (`src/t3/runtime-url.ts:7`), and signs every request with the T3 session token that `docketship setup` minted. [docs/t3-code.md](t3-code.md) lists each call.

### Claude Code

Claude Code runs inside T3 threads. Docketship writes the first message of a thread (the brief), picks the model and the permission mode, and later reads the thread's messages and questions. Setup also links docketship's skills into `~/.claude/skills` (`src/skills/install.ts:1`).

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
  T3's Browser  -->|  hub  (one, always-on Mac)  |--> state store (SQLite)
  panel   HTTPS    |  review page + /api         |    hub.sqlite
  (tailnet only)   +-----------------------------+
                          ^                ^
                          | /agent-link    | /agent-link
                          | WebSocket      | WebSocket
                   +------+-----+   +------+-----+
                   |  agent     |   |  agent     |   one per Mac that runs threads
                   +------+-----+   +------+-----+
                          |
        read-only SQLite  |  HTTP + WebSocket API
        of T3's database  v
                   +-----------------+
                   |  T3 Code server |--> Claude Code (inside each thread)
                   +-----------------+
```

On the hub's own Mac the agent reaches the hub at `http://127.0.0.1:8977`. An agent on another Mac reaches it at the address inside the pairing code (`src/onboard/join.ts:34`).

## Outbound calls

Each row below is an outbound call, with the code that makes it and the condition that turns it on. Calls to T3 on the same Mac and the agent's WebSocket to your own hub stay inside your machines and your tailnet, so they are not listed.

| Destination | What is sent | When | Source |
|---|---|---|---|
| GitHub API (`api.github.com`) | Reads of issues, pull requests and checks; the writes behind the page's row buttons, such as Merge and Close | Always. Reads use your GitHub App's installation token; the hub exits with `no GitHub App` when `githubApp` is missing from `config.json`. Row-button writes go through `gh` as you | `src/github-app/token-broker.ts:8`, `packages/hub/src/serve-live.ts:345`, `src/github-writes/merge-pr.ts:11` |
| GitHub (`github.com`) over git | `git clone` of a repo that has no checkout on that Mac | When the agent launches a thread for such a repo | `packages/agent/src/launch-prep.ts:88` |
| GitHub sign-in (`github.com/login`) | The device-flow sign-in and token refresh for the relay session | Only after you run `docketship relay-login` | `src/github-app/relay-login.ts:15`, `src/github-app/token-broker.ts:256` |
| Your relay | A sign-in request and a WebSocket that carries the webhook events | Only when `config.json` has a `relay` block and a relay session exists | `src/github-app/relay-session.ts:85`, `packages/hub/src/serve-live.ts:370` |
| Sentry | Page errors and console warnings, relayed through the hub's `/sentry-tunnel` | Only when `DOCKETSHIP_SENTRY_DSN` is set for the hub. The published package is built with an empty DSN, and the page does not start Sentry without one | `src/page/sentry.ts:10`, `packages/hub/src/serve-live.ts:446`, `package.json:71` |
| T3 Connect (`relay.t3.codes` unless `t3Connect.origin` says otherwise) | A request for the environments linked to your T3 Connect account | Only when `docketship explain` runs with a `t3Connect` block in `config.json` | `src/config/config.ts:97`, `src/cli/commands/explain-cli.ts:237` |
| npm registry | `npm install -g docketship@latest` | Only when you run `docketship update` | `src/onboard/update.ts:27` |
| TypeSafe (`api.typesafe.ai`) | The title and body of a story, to pick a model tier | Only when `TYPESAFE_API_KEY` is set in the environment or the env file | `src/model-select/tier.ts:23`, `src/model-select/select.ts:69` |
| OpenRouter (`openrouter.ai`) | A bearer-token request for the key's remaining credit, and a public model-price list | Only when `OPENROUTER_API_KEY` or an OpenCode OpenRouter key exists on that Mac | `src/model-select/openrouter-key.ts:38`, `:60` |

Claude Code talks to Anthropic from inside T3, and a thread runs `git` and `gh` as you. Docketship does not proxy those calls.

[docs/security.md](security.md) covers who can reach the hub and what the tokens allow. [docs/configuration.md](configuration.md) lists the keys and variables above.

## Maintainer docs

[docs/architecture/README.md](architecture/README.md) is the module map for people who change docketship. It links the topology, the state machines and the full T3 boundary inventory.
