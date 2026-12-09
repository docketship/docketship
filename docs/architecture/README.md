# docketship architecture map

This directory maps every docketship module: what goes in, what comes out, in which format, how well documented and how clear it is, and what can be deleted. It also holds OpenAPI files for the HTTP boundaries, state diagrams for issues, PRs, threads and rows, and a test inventory. Reviewers wrote it from `develop` at `4e7740e7` on 2026-11-03 for James's module-by-module review (issue #1820). Every claim cites `file:line`; a script checked all 1,988 citations resolve to an existing file and line.

The two per-machine bridges are gone (#2368). One hub ([modules/hub.md](modules/hub.md), `packages/hub`) serves the page and `/api`, and one agent per machine ([modules/agent.md](modules/agent.md), `packages/agent`) reports that machine's T3 threads to the hub and runs the hub's commands. The review below was written when each machine ran its own bridge process; [topology.md](topology.md), [composition.md](composition.md), [data-inventory.md](data-inventory.md), [client-api-usage.md](client-api-usage.md), [state-machines.md](state-machines.md) and [github-data-flow.md](github-data-flow.md) describe that layout, and some of their citations name files that #2368 deleted.

## Walkthrough order

1. [topology.md](topology.md): which processes run on which machine, which ones touch the state store and the sqlite files, and four layouts (A to D) that would put one app in front of the data. James picks one.
2. [composition.md](composition.md): the system built bottom-up in 13 steps, the contract at each join, the test that proves each join, and the joins no test covers.
3. The module files below, in the composition order.
4. [state-machines.md](state-machines.md): Mermaid state diagrams for the story issue, epic issue, PR, T3 thread, picker row and start queue, each transition tied to a route, webhook, T3 event or timer.
5. [tests.md](tests.md) and [lean-down.md](lean-down.md): what to prune.
6. [proposed-stories.md](proposed-stories.md): 17 stories in build order for James to approve, drop or reorder.

## System context

```mermaid
flowchart LR
  GH[GitHub] -->|webhooks| RELAY[relay Worker<br/>Cloudflare]
  RELAY -->|WebSocket frames| HUB
  HUB -->|gh CLI, App token| GH
  STATEDB[(state store<br/>sqlite, keys under hub:)]
  HUB[hub :8977<br/>packages/hub]
  HUB <--> STATEDB
  HUB --- STORE[(hub.sqlite,<br/>hub-journal/)]
  subgraph Machine["each machine (Studio, Macbook)"]
    AGENT[agent<br/>packages/agent]
    T3[T3 server and threads]
    FILES[(picker.db read-only,<br/>JSON config)]
    SIDE[CLIs, hooks, launchd]
  end
  AGENT -->|WebSocket /agent-link| HUB
  AGENT <-->|WS RPC, sqlite read| T3
  AGENT --- FILES
  SIDE --- FILES
  PAGE[picker page in T3] -->|HTTP + Socket.IO| HUB
  FRAME[wall frame] -->|HTTP poll| HUB
```

## HTTP boundaries

| File | Serves | Operations | Check |
|---|---|---|---|
| [openapi/relay.yaml](openapi/relay.yaml) | the Cloudflare relay Worker | 3 | `pnpm dlx --package=@redocly/cli@latest redocly lint docs/architecture/openapi/*.yaml` exits 0 on both files (109 warnings, no errors, 2026-11-04) |

Clients of those routes: [client-api-usage.md](client-api-usage.md). The non-HTTP boundaries: [t3-boundary.md](t3-boundary.md) (28 calls to T3), [github-data-flow.md](github-data-flow.md) (webhook path and every GitHub read), [data-inventory.md](data-inventory.md) (75 stores, their readers and writers).

## Modules

Grades run from 1 (opaque) to 5 (obvious from names and types). Each file gives the reasons with `file:line`.

| Step | Module | Clarity | File |
|---|---|---|---|
| 1 | ports and adapters | 4 | [modules/ports-adapters.md](modules/ports-adapters.md) |
| 2 | core (pure derivation) | 3 | [modules/core.md](modules/core.md) |
| 3 | state (StateStore over sqlite, memory) | 3 | [modules/state.md](modules/state.md) |
| 4 | config | 3 | [modules/config.md](modules/config.md) |
| 4 | policy | 3 | [modules/policy.md](modules/policy.md) |
| 5 | producer (GitHub readers and parsers) | 2 | [modules/producer.md](modules/producer.md) |
| 6 | github-mirror | 4 core, 3 adapters | [modules/github-mirror.md](modules/github-mirror.md) |
| 6 | relay | 4 | [modules/relay.md](modules/relay.md) |
| 6 | github-app | 3 | [modules/github-app.md](modules/github-app.md) |
| 7 | t3 | 2 | [modules/t3.md](modules/t3.md) |
| 10 | launch | 3 | [modules/launch.md](modules/launch.md) |
| 10 | hub (`packages/hub`) | 3 | [modules/hub.md](modules/hub.md) |
| 10 | agent (`packages/agent`) | 4 | [modules/agent.md](modules/agent.md) |
| 10 | templates (thread briefs) | 3 | [modules/templates.md](modules/templates.md) |
| 11 | page | 3 | [modules/page.md](modules/page.md) |
| 11 | frame | 4 | [modules/frame.md](modules/frame.md) |
| 13 | hooks | 3 | [modules/hooks.md](modules/hooks.md) |
| 13 | cli (32 subcommands) | 4 router, 3 handlers | [modules/cli.md](modules/cli.md) |
| side | model-select | 3 | [modules/model-select.md](modules/model-select.md) |
| side | limits, budget, tokens | 4 | [modules/limits-budget.md](modules/limits-budget.md) |
| side | audit, verify, done-check | 3 | [modules/audit-verify.md](modules/audit-verify.md) |
| side | onboard | 4 onboard, 3 root files | [modules/onboard.md](modules/onboard.md) |
| side | sandbox, swarm, raptor | 4 | [modules/sandbox-swarm.md](modules/sandbox-swarm.md) |
| side | remaining `src/*.ts` files | 3 | [modules/root-misc.md](modules/root-misc.md) |

New module files start from [modules/_template.md](modules/_template.md).

## Findings that cut across modules

- Four CLIs open `picker.db` read-only, and the `mirror` CLI opens the state store directly ([data-inventory.md](data-inventory.md)).
- The page casts 32 `/api` responses with `as` and recomputes 25 decisions the server already made ([client-api-usage.md](client-api-usage.md)).
- "Waits on James" is computed at 8 sites, and "deferred until end of local day" at 4 ([derivation-pipeline.md](derivation-pipeline.md)).
- The thread-ending grammar has 10 text copies and 6 parsers ([t3-boundary.md](t3-boundary.md)).
- 264 of 370 unit test files drive internals; 568 assertions count calls; 864 test titles carry an issue number ([tests.md](tests.md)).
- The import graph has 38 edges that point against the composition order, including `src/core/` importing `src/hooks/`, `src/producer/` and `src/config/config.ts` ([composition.md](composition.md)).

## Prior reviews

- `docs/analysis/2026-10-29-v1-architecture-review.md`: the 21-item 1.0 review. Epic #1068 holds its ten Must items. Item 21 asked for this map.
- `docs/analysis/2026-10-26-data-architecture-review.md`: the data review before it.
