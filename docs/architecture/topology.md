# Topology: which processes run where, and which of them touch stored data

Measured: 2026-11-11 at `2ea87c766`: one command, the `rg -n 'x-github-event\|x-hub-signature' src` row of "Gaps between the target and the code", which still returns nothing (exit 1). Every other count on this page (182 `gh` call lines, 28 T3 calls, 52 page call sites, 20 body routes (`openapi/bridge.yaml`, deleted in #2368), 32 `as` casts, 25 re-derived decisions, five `ChangeSchema` definitions) is copied from the pages [github-data-flow.md](github-data-flow.md), [t3-boundary.md](t3-boundary.md), [client-api-usage.md](client-api-usage.md), [modules/state.md](modules/state.md) or `openapi/bridge.yaml` (deleted in #2368), and stays the 2026-11-04 snapshot at `4e7740e7`. This page is a decision record: layout B is chosen, and a count here is not the current layout's count. For today's processes read [README.md](README.md), [modules/hub.md](modules/hub.md) and [modules/agent.md](modules/agent.md).

When this map was drawn, docketship ran one bridge process per machine. Each bridge held the state store client itself, and no single app owned the data. This file maps the processes as built on `develop` at `4e7740e7`, compares that map with the target the owner described on 2026-11-03, and lists four layouts that would close the gap. the owner picked layout B on 2026-11-05 (see "Direction chosen").

#2368 (PR #2850) deleted both bridges. One hub (`packages/hub`) and one agent per machine (`packages/agent`) replaced them. The sections "Current processes" and "Gaps between the target and the code" describe the layout at `4e7740e7` in the present tense; a path there that #2368 deleted carries `(deleted in #2368)`. For today's processes read the system context in [README.md](README.md), [modules/hub.md](modules/hub.md) and [modules/agent.md](modules/agent.md).

## Target, as the owner stated it

- A shared state store lives somewhere.
- One running app wraps that store.
- That app receives every webhook and every request, fetches data for T3, and serves as the data repository for every interface.
- Interfaces (the picker, the frame, hooks, CLIs) reach data through the app's API, never the database.
- The app sits between agents, interfaces, workers, queues, GitHub and T3, and every type, format and state on those edges is explicit.

## Current processes

The processes at `4e7740e7`, before #2368.

```mermaid
flowchart LR
  GH[GitHub] -- webhooks --> RW[relay Worker + Durable Object<br/>Cloudflare]
  RW -- WebSocket frames --> BJ
  RW -- WebSocket frames --> BM
  subgraph Studio
    BJ[bridge<br/>Node, 127.0.0.1]
    TJ[T3 server + threads]
    RD[(State store<br/>tailnet only)]
    DBJ[(picker.db, state.db,<br/>JSON files)]
    CJ[CLIs, hooks, launchd jobs]
    FR[frame server :8975]
  end
  subgraph Macbook
    BM[bridge]
    TM[T3 server + threads]
    DBM[(picker.db, state.db,<br/>JSON files)]
    CM[CLIs, hooks, launchd jobs]
  end
  BJ <--> RD
  BM <--> RD
  BJ -- gh CLI --> GH
  BM -- gh CLI --> GH
  BJ -- WS RPC, HTTP, sqlite read --> TJ
  BM -- WS RPC, HTTP, sqlite read --> TM
  BJ -. remote environment .-> TM
  BJ <-- GET /api/limits/usage --> BM
  BJ --- DBJ
  BM --- DBM
  CJ --- DBJ
  CJ --- RD
  CM --- DBM
  FR -- HTTP poll --> BJ
  P[picker page in T3] -- HTTP + SSE --> BJ
```

Each edge, with its source:

| Edge | Mechanism | Source |
|---|---|---|
| GitHub to relay | `POST /github/webhook`, HMAC-checked in the Worker | `relay/src/index.ts:326-331`, `openapi/relay.yaml` |
| relay to bridge | `GET /bridge` WebSocket (`relay/src/index.ts:334`, opened at `:82`); `fanOut` sends each frame (`:273`); a bridge parses each frame | `src/github-app/relay-source.ts:156` |
| bridge to the store | `opts.stateStore` (tests), else `openStateStore(url)` when `config.stateStore.url` or the state store URL variable is set; otherwise `syncStore` is `null` | `src/server/wire-stores.ts:144-147` (deleted in #2368) |
| bridge to GitHub | 182 `gh` call lines in 51 files; one spawn site | `github-data-flow.md`, `src/adapters/node.ts:25` |
| bridge to T3 | 28 distinct calls over HTTP, WebSocket RPC, sqlite and files | `t3-boundary.md` |
| bridge to bridge | `GET <peerUrl>/api/limits/usage` for the thread cap and the automation owner | `src/limits/peer.ts:6-21` (deleted in #2368) |
| holder election | a store lease; the holder reads GitHub and T3, followers forward writes through `sync:requests` | `packages/core/src/lease.ts:40`, `src/sync/synced-reader/requests.ts:23` (deleted in #2368) |
| page and frame to bridge | HTTP and SSE only; 52 page call sites, 6 frame calls | `client-api-usage.md` |
| bridge to page | binds `127.0.0.1`; tailnet devices reach it through `tailscale serve`; no route checks a token | `src/server.ts:73` (deleted in #2368), `modules/server.md` "Auth and exposure" (deleted in #2368) |

## Gaps between the target and the code

| Target property | Current state | Evidence |
|---|---|---|
| One app wraps the store | Every bridge opens its own store client. The `mirror` CLI opens the store too. | `src/server/wire-stores.ts:146` (deleted in #2368), `src/cli/commands/mirror-sync-cli.ts:39` |
| The shared store holds the state | The store is optional. Without it a bridge keeps `seen` in `state.db` and claims, budgets and the post-merge claim in memory, so a lone bridge loses them on restart. | `src/server/wire-stores.ts:159-170` (deleted in #2368) |
| The app receives every webhook | The relay Worker receives every webhook. No bridge route reads `x-github-event` or `x-hub-signature`. | `rg -n 'x-github-event\|x-hub-signature' src` returns nothing (run in the github-ingress review) |
| One writer per data set | Up to three storage paths for one record, chosen at wiring time (prefs, start queue, thread records). | `src/server/wire-stores.ts:178-181` (deleted in #2368), `src/server/wire-launch.ts:193,250` (deleted in #2368), `src/server/wire-automation.ts:491` (deleted in #2368) |
| Interfaces use the API | The page and the frame use HTTP only. Four CLIs open `picker.db` read-only, the `mirror` CLI opens the store, the launchd updater writes `.updater-state.json` that a bridge reads, and both hooks keep their own files. | `data-inventory.md`, its "Direct access" section |
| Explicit types on every edge | Bridge request bodies are zod-parsed on all 20 body routes. The page casts 32 responses with `as`. Six T3 calls have no runtime check. Stored values carry no schema version, and `ChangeSchema` is defined five times. | `openapi/bridge.yaml` (deleted in #2368), `client-api-usage.md`, `t3-boundary.md`, `modules/state.md` |
| One place decides state | The page re-derives 25 decisions the server made; the frame re-derives 5. | `client-api-usage.md`, "Decisions the page re-derives" |
| Authenticated API | No route checks a bearer token; access rests on loopback binding and the tailnet. | `modules/server.md` (deleted in #2368) |

Two constraints fix part of the layout whatever the owner picks:

1. T3 runs on each machine, and its threads, worktrees and sqlite file are local to that machine. Something on each machine has to launch threads and read T3. A single cloud app cannot do that alone.
2. The relay Worker already runs in Cloudflare with a Durable Object that logs deliveries in SQLite (`relay/src/index.ts:116,130`). The Worker is the only always-on, internet-reachable piece today.

## Layouts

### A. Peer bridges, tightened (smallest change)

Keep one bridge per machine and the store lease. Move the four `picker.db` CLIs and the `mirror` CLI onto bridge HTTP routes. Make the store required, so the optional branches in `wire-stores.ts` go. Add a bearer token on every route.

- Meets: interfaces through the API; one schema per edge.
- Misses: "one app wraps the store". Two bridges still write the store, coordinated by a lease.
- Breaks when: the lease holder dies mid-write; followers already handle this today, so the risk does not grow.

### B. Hub on Studio, an agent per machine

Split each bridge into a hub and an agent. The hub is the only store client: it holds the GitHub reader, the mirror, the rows API, the action pipeline and the relay WebSocket. The agent runs on each machine, talks to the local T3, launches threads, and holds one WebSocket open to the hub: thread changes go up and launch commands come down (see "Direction chosen"). The picker and the frame talk to the hub.

- Meets: every target property.
- Misses: cloud. Studio going down stops Macbook's picker.
- Breaks when: Studio sleeps or restarts. Macbook's agent then keeps its threads running but loses its picker until the hub returns.
- Code impact: `src/sync/` (deleted in #2368; lease, follower, requests) and `src/limits/peer.ts` (deleted in #2368) go. The agent link becomes one zod message union shared by hub and agent.

### C. Hub in Cloudflare, an agent per machine

Same split as B. The relay Worker grows into the hub. Durable Object storage (SQLite) replaces the shared store. The agent on each machine opens the existing `/bridge` WebSocket and adds an HTTP API for snapshots and launch commands.

- Meets: every target property, plus cloud.
- Misses: the 1.0 review's Won't (a hosted work-state service; the shared store stays one that both bridges reach, `docs/analysis/2026-10-29-v1-architecture-review.md`, section "Won't"). Choosing C reverses that line.
- Breaks when: Cloudflare or the internet link drops. Each agent then needs a local read-only cache to keep its own threads moving.
- Code impact: `src/state/` store adapters, `src/sync/` (deleted in #2368) and the self-hosted store on Studio go. GitHub reads move from the `gh` CLI to the GitHub App's REST and GraphQL calls inside the Worker. `relay/src/index.ts:27` already imports `src/github-mirror/webhook.ts`, so the mirror core already runs in the Worker.

### D. Hub on a small always-on host (VPS or Fly), an agent per machine

Same split as B, with the hub and the store on a host that neither laptop's sleep affects.

- Meets: every target property, plus always-on.
- Misses: nothing in the target; adds a host to pay for and patch.
- Breaks when: the host drops; same agent cache need as C.

## Direction chosen (2026-11-05)

The owner picked layout B: one hub on Studio, which is always on, and a stateless agent on each machine. The hub moves to a VPS (layout D) by changing its URL once #1944 brings its memory down. On 2026-11-05 Macbook's bridge measured 1,181,872 KB RSS and a 266 MB live heap after GC, too large for a 512 MB host.

```mermaid
flowchart TB
  subgraph Clients["clients: HTTP + SSE only, bearer token"]
    PAGE[picker page]
    FRAME[wall frame]
    CLI[CLIs]
    HOOKS[Claude hooks]
  end
  GH[GitHub] -->|webhooks| RELAY["relay Worker (Cloudflare)"]
  RELAY -->|one WebSocket| API
  subgraph Hub["hub: one process, Studio now"]
    API["hub API: packages/hub/src/app.ts"]
    ROWS["rows + actions: packages/hub/src/rows-service.ts"]
    READ["GitHub reader + mirror"]
    LINK["agent link"]
    STORE[("State store: the only picker state")]
    CORE["core rules + ports/adapters"]
    API --> ROWS --> READ --> STORE
    ROWS --> LINK
    ROWS --> CORE
  end
  Clients --> API
  READ -->|gh / App API| GH
  AJ["agent on Studio"] <-->|WebSocket over the tailnet| LINK
  AM["agent on Macbook"] <-->|WebSocket over the tailnet| LINK
  AJ --> TJ["T3 on Studio: RPC + statev2.sqlite"]
  AM --> TM["T3 on Macbook: RPC + statev2.sqlite"]
```

### Agent link

- **Agent dials out.** Each agent opens one WebSocket to the hub and reconnects after sleep or a network drop. The hub never connects to a machine, so the link works the same with the hub on Studio or a VPS.
- **Changes, not snapshots.** The agent sends one full thread snapshot on connect, then only the threads that changed. Each message carries a sequence number; after a reconnect the hub asks for the messages after the last one it holds.
- **Commands down the same socket.** Launch, message, settle, interrupt and delete go hub to agent; each gets a reply message with the same request id.
- **One contract.** A zod discriminated union in one shared module types every message both ways; an AsyncAPI file documents it. Plain HTTP on the agent serves only `/health`.
- **Why not plain HTTP.** Per-request HTTP means the hub polls each agent and resends whole state. A bridge re-read 2,544 threads with 6 messages each per refresh (Macbook, 2026-11-05), part of #1944.

The agent covers the 11 T3 calls that are local to a machine: SQLite (S1, S2), files (S3-S6), DevTools (S7) and `open` (S9) in `t3-boundary.md`. It also carries launch, message and settle, so the hub reaches T3 only through the agent.

### GitHub access

The owner approved this split on 2026-11-05:

- **Reads come from the hub.** Webhooks keep the hub's mirror current. The hub serves issues, PRs and checks from the mirror over its API, and reads GitHub with the App's installation token (`src/github-app/token-broker.ts`) only to fill gaps. Each installation has its own budget, apart from the owner's `gh` login.
- **Threads read through docketship.** Briefs tell threads to read with a `docketship` read command backed by the hub routes, and to use `gh` for writes. No thread-facing read of the mirror exists today; threads call `gh` for reads too.
- **Threads write as the App.** The hub hands out installation tokens through a credential helper that sets `GH_TOKEN`, refreshed before the one-hour expiry. Issues, comments and PRs show `docketship[bot]`. Commits name the owner as author, so GitHub shows them as his, pushed by the bot.
- **The owner's login stays for merges and approvals,** and for any repo where the App is not installed.
- **The hub counts all GitHub traffic** and slows threads before a budget runs out.
- **Thread instructions carry the split.** `src/templates/_work-rules.md` (included in every story brief) gets a "GitHub access" rule: read through the `docketship` read command, write through `gh` as the App, leave merges and approvals to the owner's login, and never set `GH_TOKEN` by hand. The read command (`docketship gh get`) and the token command (`docketship gh-token`) shipped first (#2054); the rule landed after the cutover (#4010). `tests/unit/brief-goldens.test.ts` asserts that each golden holding the `Red checks` rule also holds `GitHub access`, and that the rule names both commands as `src/cli/commands.ts` spells them. The brief renders both commands as the bundle's Node and `cli.js` paths, and the write form runs `gh` only after a lookup that printed a token (#4396, `tests/unit/brief-gh-token.test.ts`).

### Hub API

The owner set these on 2026-11-05:

- **Feathers builds the hub.** Feathers is the owner's default backend framework. The hub's API is Feathers services; Hono stays in the relay Worker (`relay/src/index.ts`), where it runs on Cloudflare Workers, and in the wall frame's own process (`src/frame/serve.ts`, `src/frame/probe.ts`, #3320), which serves the frame outside the hub (#4114). `tests/unit/hono-importers.test.ts` fails when any other file under `src/`, `packages/` or `relay/` imports Hono. The 17 files that imported Hono in the per-machine bridge were replaced as the hub replaced that bridge's routes (#2368 deleted the per-machine bridge). No earlier record chose Hono: it arrived with the first scaffold (#1, 2026-09-24).
- **Resources, not verbs.** Each resource is one service (rows, views, prefs, repos, templates, limits, seen, setup, theme) with `find`, `get`, `create`, `patch` and `remove`. Custom verbs use `feathers-rpc` (see below). The `apply` routes become writes on the resource they change; the four theme routes become one `theme` service.
- **Static files leave the API.** `/`, `/settings`, `/setup`, `page.js`, `page.css`, `layout.css` and `theme.css` are served by a static handler and drop out of the spec.
- **Schemas generate the spec.** Each service declares its request and response schemas; the OpenAPI file and the page's typed client come from them, replacing the hand-written `docs/architecture/openapi/bridge.yaml` (deleted in #2368) and the page's 32 `as` casts.
- **Paths group by layer.** The first segment after `/api` names one resource group, one Feathers service family and one OpenAPI tag; deeper segments are only sub-resources of it. The spec lists groups in this order, and each group's paths together. Today's 46 API paths map like this (the owner approved the rule on 2026-11-05; the exact moves are checked in the spec step). On 2026-11-24 the owner added the 25 groups below the first ten to the plan (#4011); none folds into the ten. The table lists 35 groups, and `/api/theme` serves one path in the spec (`theme/report`); its other three cells still name paths the hub serves under `machine`. A path whose first segment is not its group's name (`seen` under `rows`) is a pending move: the guard in `tests/integration/hub/hub-openapi.test.ts` allows it until the move's PR deletes it from the table, and the spec then serves exactly the 35 first segments.

| Group | Takes today's paths |
|---|---|
| `/api/rows` | `rows`, `rows/stream`, `rows/{subject}/actions`, `rows/{id}/log`, `rows/{id}/path`, `rows/{subject}/marker-writes`, `rows/seen`, `rows/bindings` |
| `/api/views` | `views`, `views/{name}`, `views/{name}/publish` |
| `/api/me` | `me/prefs`, `me/prefs/{key}`, `me/viewer`, `presence` |
| `/api/repos` | `repos`, `repos/{owner}/{name}`, `repos/autostart`, `repos/projects` |
| `/api/templates` | `templates`, `templates/{action}`, `templates/{action}/preview` |
| `/api/limits` | `limits`, `limits/autostart`, `limits/budget`, `limits/model-select`, `limits/providers`; `limits/usage` goes with the peer bridge |
| `/api/setup` | `setup`, `setup/repos/apply`, `setup/repo-setup/apply`, `setup/choices`, `setup/events/sign-in`, `setup/first-view/apply`, `tailnet-access` |
| `/api/theme` | `host-appearance`, `t3-theme`, `theme-setup`, `theme/report` |
| `/api/frame` | `frame/closes`, `frame/supply`, `frame/tokens` |
| `/api/system` | `health`, `system/updater`, `system/readiness`, `sync`, `system/activity`, `system:fix-error`, `refresh` |
| `/api/api-tokens` | `api-tokens`, `api-tokens/{id}` |
| `/api/lessons` | `lessons`, `lessons/{id}` |
| `/api/asks` | `asks`, `asks/{id}` |
| `/api/bugs` | `bugs` |
| `/api/build` | `build` |
| `/api/docs` | `docs`, `docs/{file}` |
| `/api/doctor` | `doctor` |
| `/api/env` | `env` |
| `/api/flow` | `flow` |
| `/api/hub-resource` | `hub-resource/{id}` |
| `/api/journal` | `journal` |
| `/api/lifecycle` | `lifecycle` |
| `/api/merge-lane` | `merge-lane`, `merge-lane:pause`, `merge-lane:resume` |
| `/api/machine` | `machine`, `machine/{id}` |
| `/api/machines` | `machines/{id}` |
| `/api/openapi` | `openapi.json` |
| `/api/order` | `order/{repo}` |
| `/api/policy-ceiling` | `policy-ceiling` |
| `/api/recurring` | `recurring` |
| `/api/replay` | `replay/stats` |
| `/api/repo-settings` | `repo-settings` |
| `/api/row-log` | `row-log` |
| `/api/runway` | `runway` |
| `/api/sessions` | `sessions`, `sessions/{id}` |
| `/api/setup-page` | `setup-page` |
| `/api/scorecard` | `scorecard:backfill` |
| `/api/server-stop` | `server-stop` |
| `/api/status-review` | `status-review` |
| `/api/story-budget` | `story-budget` |
| `/api/threads` | `threads`, `threads/{id}`, `threads/{id}/replay`, `threads/{id}/replay/export` |
| `/api/touchpoints` | `touchpoints` |
| `/api/walkthrough` | `walkthrough` |

- **A group holds one resource shape.** Every path in a group returns that resource, a list of it, or a sub-resource of it. Today's `rows` tag mixes five unrelated shapes (`/api/updater` returns `{ problem }`, `/api/sync` the lease status, `/api/providers` a provider catalog), because the hand-written `bridge.yaml` tagged each route by the source file that registered it (`src/app/rows-routes.ts:23,25,147`, deleted in #2368), not by path.
- **Commands are not resource writes.** A POST that triggers work, such as `/api/refresh`, is either removed (webhooks keep the hub's mirror current) or becomes a `feathers-rpc` custom method on its group (`POST /api/system:refresh`). A write that changes a resource uses `create`, `patch` or `remove` on that resource.
- **Feathers query and result shapes.** Every `find` takes the Feathers query syntax (`$limit`, `$skip`, `$sort`, `$select`, `$in`, `$nin`, `$lt`, `$lte`, `$gt`, `$gte`, `$ne`, `$or`) and returns the paginated page `{ total, limit, skip, data }`. Every error is a Feathers error (`BadRequest`, `NotAuthenticated`, `NotFound`, `Conflict` and the rest) carrying `{ name, message, code, className, data }`. No service invents its own filter parameters or error body.
- **Custom verbs use `feathers-rpc`.** A call that is not `find`, `get`, `create`, `update`, `patch` or `remove` is a custom method on its service, reached as `POST /api/<group>:<verb>` or `POST /api/<group>/<id>:<verb>` through the `feathers-rpc` middleware (npm `feathers-rpc` 1.0.6). Row actions become `POST /api/rows/{subject}:settle`, `:start`, `:approve` and so on, replacing `POST /api/rows/{subject}/actions` with an `op` body. Each service lists its verbs in `methods`, and `allowedRpcVerbs` limits the middleware to the declared set. The README's example mounts it on the Express REST transport.
- **A test enforces the grouping.** The spec test fails when a path's tag differs from its first segment after `/api`, or when a group's responses use a schema outside that group.
- **Every call is authenticated.** A Feathers authentication hook checks a bearer token on every service call.
- **Live updates use Feathers events.** Service events over the WebSocket transport replace the former bridge's `/api/rows/stream` SSE route (deleted in #2113; the page follows the hub's events through `socket.io-client`). The agent link can ride the same transport.
- **The hub writes to GitHub as the owner on Studio** (2026-11-06). The page's write actions run with the hub machine's `gh` login, as the former bridge's did; reads stay on the App token. The live hub turns on `--allow-commands` in the deploy that switches the page's action buttons to the hub. `reqts/hub-row-actions.md` holds the rows group's action stories.
- **The page got the hub token from the per-machine bridge until the page moved** (2026-11-06). Until the page moved to the hub (epic #2005, step 9), a bridge served it and handed it the hub's URL and bearer token in the page config. The hub allows CORS from the tailnet origins. The socket sends the token in its auth step. `reqts/hub-rows-read.md` holds the rows group's stories.

### Lean-down decisions

- Snooze stays (the owner, 2026-11-05). T3 snoozes threads too; T3's threads table has no snooze column, so the agent finds where T3 keeps it before rows can use it.
- The token broker stays; it backs the GitHub access split above.
- **Retired things leave the tree** (the owner, 2026-11-05). Agents copy patterns from existing code and docs, so retired code, specs, notes, tests and examples are deleted in the PR that retires them, with git history as the backup and the PR body naming the last commit that holds each path. No in-repo `archive/` folder. Every `reqts/` spec gets a status line (active or shipped); a superseded spec is deleted. The 63 `docs/analysis/` notes and 83 specs get sorted into keep and delete as a list for the owner.
- **The layout follows the plan.** The code moves into workspace packages as each hub step lands: `packages/contracts`, `packages/core`, `packages/hub`, `packages/agent`, and a web and a cli package that do not exist yet, with `relay/` unchanged. At `4e7740e7`, `src/` held 84 loose files (17 of them `*-cli.ts`) beside 31 folders.
- The 19 small candidates left in `lean-down.md` ship as one cleanup PR before the hub work. `src/sync/` (deleted in #2368), `src/limits/peer.ts` (deleted in #2368) and the four one-off commands go in the hub steps that replace them.

### Lessons carried in (the owner, 2026-11-05)

From poteto's pstack guide (`docs/analysis/2026-10-27-verification-lessons.md`) and the Raptor loop (`reqts/raptor-review.md`):

- **The hub ships its own driver.** The hub-skeleton step includes a JSON-printing CLI built on the Feathers client and a sandbox hub with a fake agent, growing from `src/sandbox/` (#947), so a thread can launch, snapshot rows and call a verb to check its own work. Errors name the next step.
- **A feature map is generated.** The catalog of user-facing features comes from the service list, the `feathers-rpc` verbs and the state tables.
- **Each decision is a guard test.** An API tag equals its first path segment; no Hono import under the hub; `find` takes only Feathers query syntax; no `archive/` or `legacy/` directory; no `as` cast in the web package.
- **The hub counts calls per service method.** A route or verb with no call in 30 days becomes a Raptor deletion candidate, and Raptor's timing scenarios run against the Feathers API with a p50 and p95 per method.
- **Defects, not volume.** The audit digest counts defects that reach `develop`.

## Order

1. Write the agent link contract: the zod message union and its AsyncAPI file, from the routes a bridge serves its peer and the T3 calls in `t3-boundary.md`.
2. Put the agent's T3 calls behind that link. `src/t3/` and `src/launch/` become the agent; `src/core/`, `src/producer/`, `src/shell/` (deleted in #2368), `src/app/` (deleted in #2368) become the hub.
3. Move the CLIs onto hub routes.
4. Delete `src/sync/` and `src/limits/peer.ts` once one hub holds the reader (deleted in #2368).

## Delivery (the owner, 2026-11-05)

- **One orchestrator thread** owns the rebuild end to end and works from this plan. Sonnet subagents do most of the build, each in its own worktree; the orchestrator reviews their output and runs every check itself.
- **Stories are filed just in time.** Only the next two or three stories exist as issues; later steps stay as lines in this plan. Each story's Done-when items are `test:` or `cmd:` lines taken from its plan step.
- **The review thread orchestrates** (the owner chose it over a fresh thread, 2026-11-05).
- **Rebuild stories carry a `rebuild` label and never `approved`.** The hub's autostart takes a listed repo's `approved` stories by default (`src/launch/autostart.ts:117`, read by `packages/hub/src/rows-service.ts`); the owner's yes is quoted in each issue body instead.
- **Superseded issues close only from a list the owner approves.** Each entry names the issue and the plan step that replaces it.
- **The rebuild stays out of the picker's autostart.** Hygiene runs before every push: a repo's `pr-preflight.sh` where it has one, the Done-when check and the related-stories check.
- **PRs open as drafts.** docketship merges a PR the moment its checks pass (`merge_window: 0`), so a rebuild PR opens with `--draft` and is marked ready only after its independent review's findings are pushed. Three PRs merged mid-review on 2026-11-05 (#1824, #1959, #2012).
- **Two lanes.** Lane A changes nothing at runtime (cleanup, `reqts/` catch-up, #1944). Lane B starts with the agent link contract, then builds the agent and the Feathers hub skeleton against it in parallel, then state tables and GitHub access. Cutover follows both lanes.
- **Cutover goes one path group at a time** (the owner, 2026-11-05). Each hub group (`/api/rows`, `/api/views`, `/api/me` and the rest in "Hub API") ports as its own story: the hub serves the group, the page's client for that group switches to the hub, and the per-machine bridge's routes for it are deleted in the same PR (all of them are gone: #2368). A group can port a sub-part of a module before the whole module moves. A group can also port in parts, such as the rows group's reads before its actions (the owner, 2026-11-06); each PR deletes the per-machine bridge's routes for the part it ports; the hub may import the existing `src/` code until that code moves into a package. No step switches everything at once.
- **Runtime: Node now, Bun measured** (the owner raised Bun on 2026-11-05). The hub runs on Node 24 like the rest of the repo. Once the hub serves real rows, one story runs the same hub under Node and Bun against the same recorded load and compares RSS, live heap after GC, p95 per service method and test-suite compatibility; Bun replaces Node for the hub only if it wins on memory with no failing tests. The agent stays on Node: it reads T3's SQLite through `node:sqlite` (`src/t3/db.ts`).

## Decisions taken

- Layout: B now, D later by URL (the owner, 2026-11-05).
- Hub-to-agent transport: one agent-initiated WebSocket carrying changes and commands (the owner, 2026-11-05).
- `ladder-migrate`, `migrate-overrides`, `derive-p90` and `push-timing` are not needed (the owner, 2026-11-05); they join `lean-down.md`.
- Open: whether the shared store becomes required, which deletes the lone-bridge sqlite and memory fallbacks (`src/server/wire-stores.ts:159-170` (deleted in #2368)). With one hub, a hub on a `memory:` store loses claims and budgets on restart.
