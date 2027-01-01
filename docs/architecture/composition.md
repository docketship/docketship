# Composition: building docketship bottom-up

This document gives a review order for the system. Each step adds one layer, names the contract to the layers below it, and names the test that exercises the new layer together with the old ones. Module detail lives in [modules/](modules/); this file covers only the joins.

Evidence rules: file:line cites come from `rg` runs in this worktree (branch `story/architecture-review`) on 2026-11-04. Import counts at `4e7740e7` came from a throwaway Node script that is not committed; `scripts/measure-architecture.ts layers` replaces it (see the `Measured:` line). The check per pair is reproducible with `rg "from '(\.\./)+<dir>/" src/<dir>`.

Measured: 2026-11-11 at `2ea87c766`: the import matrix in "Import matrix after #2368", by `node --experimental-strip-types scripts/measure-architecture.ts layers` (the script resolves every relative `from '...'` in `src/` and `relay/` to one of the 13 layers in "Steps by layer", skips imports inside one layer and files in no layer, and prints the matrix). Run with `--root <checkout>` at `4e7740e7`, it prints the 38 backward imports below and every cell of the matrix below except row 13: there it counts 39, 3, 3, 42, 30, 4, 15, 3, 1 and 3 where the 2026-11-04 matrix has 41, 3, 4, 42, 31, 5, 15, 3, 1 and 3, and it leaves column 11 empty where that matrix has 2. The matrix under "Import matrix", the layer diagram, the backward-import table, the step sections and the summary table stay the 2026-11-04 snapshot at `4e7740e7`; the step sections' join-file counts have no script.

Status after #2368: that change deleted step 8 (shell), step 9 (sync) and step 12 (app + server) and the per-machine bridge process they built. `packages/hub` now derives the rows, runs the automation, reads GitHub and serves `/api` ([modules/hub.md](modules/hub.md)), and `packages/agent` reports each machine's T3 threads to the hub ([modules/agent.md](modules/agent.md)). The import counts, the matrix and the diagram below were taken at `4e7740e7`, before the deletion. A path followed by `(deleted in #2368)` names a file that no longer exists.

## Build order and why it differs from the first draft

The first draft order was: ports-adapters, state, config + policy, github-mirror + relay + github-app, producer, t3, core, shell, sync, launch + templates, app + server, page + frame, hooks + cli. With the same layer mapping, that order has 72 imports that point from a lower step to a higher one. The order below has 38. Three moves account for the difference.

| Move | Import evidence |
|---|---|
| core goes from step 7 to step 2 | 11 producer, 10 t3, 50 shell, 25 launch, 2 state and 2 policy imports of `src/core/` exist. Core makes 4 imports outside itself (matrix row 2). |
| producer goes before github-mirror, relay and github-app | github-mirror imports producer 7 times and github-app 5 times (12 in matrix row 6, column 5). Producer imports github-app 2 times (`src/producer/issue-graph/fetch.ts` imports `../../github-app/gh-env.js` and `token-broker.js`). |
| page + frame goes before app + server | app imports page 5 times and frame once (`rg "from '\.\./page/" src/app`, `src/app/*` (deleted in #2368)). page and frame import no file of `src/app/` or `src/server/` (deleted in #2368). The 6 backward imports left in this pair come from `src/page/` and `src/frame/` importing `src/limits/`, `src/tokens/` and `src/host/tailnet-access.ts`, which the mapping places in step 12. |

Steps by layer:

| Step | Layer | Directories and root files in the mapping |
|---|---|---|
| 1 | ports-adapters | `src/ports/`, `src/adapters/`, `src/util/` |
| 2 | core | `src/core/` |
| 3 | state | `src/state/`, `json-file.ts`, `json-map-store.ts`, `prefs-store.ts`, `seen-store.ts`, `reviewed-store.ts` |
| 4 | config + policy | `src/policy/`, `config.ts`, `local-config.ts`, `dev-config.ts`, `env-file.ts`, `registry.ts`, `model-policy.ts`, `repo-policy.ts`, `saved-view.ts`, `policy-cli.ts` |
| 5 | producer | `src/producer/` |
| 6 | github-mirror + relay + github-app | `src/github-mirror/`, `src/github-app/`, `relay/` |
| 7 | t3 | `src/t3/` |
| 8 | shell | `src/shell/` (deleted in #2368) |
| 9 | sync | `src/sync/` (deleted in #2368) |
| 10 | launch + templates | `src/launch/`, `src/templates/`, `start.ts`, `templates.ts`, `launch-spec.ts`, `template-source.ts`, `brief-lines.ts`, `context-bundle.ts`, `bind-thread.ts`, `follow-up-model.ts` |
| 11 | page + frame | `src/page/`, `src/frame/` |
| 12 | app + server | `src/app/` (deleted in #2368), `src/server/` (deleted in #2368), `src/activity/`, `src/limits/`, `src/onboard/`, `app.ts`, `server.ts`, `drain.ts`, `loopback-guard.ts`, `tailnet-access.ts`, `view-routes.ts`, `template-routes.ts`, `entrypoint.ts` |
| 13 | hooks + cli | `src/hooks/`, `src/cli/`, `cli.ts`, every `*-cli.ts` |

Not mapped to a step (their imports are left out of the counts): `src/model-select/`, `src/budget/`, `src/tokens/`, `src/audit/`, `src/verify/`, `src/sandbox/`, `src/raptor/`, and root files not listed above (for example `provider-profile.ts`, `merge-pr.ts`, `done-check.ts`).

## Import matrix

Cell (row R, column C) is the number of import statements in layer R that name a file in layer C. A cell to the right of the diagonal is a backward import.

| from \ to | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 ports-adapters |  |  |  |  |  |  |  |  |  |  |  |  |  |
| 2 core |  |  |  | 1 | 1 |  |  |  |  |  |  |  | 2 |
| 3 state | 11 | 2 |  |  | 1 |  |  |  |  |  | 1 |  |  |
| 4 config+policy | 6 | 2 | 3 |  | 2 |  |  | 1 |  | 1 | 1 |  |  |
| 5 producer | 17 | 11 | 1 | 1 |  | 2 | 2 | 1 |  |  |  |  |  |
| 6 mirror-relay-app | 13 | 1 | 2 | 3 | 12 |  |  |  |  |  |  |  |  |
| 7 t3 | 26 | 10 |  | 4 | 3 |  |  | 4 |  | 4 | 1 |  |  |
| 8 shell | 28 | 50 | 3 | 4 | 39 | 5 | 6 |  |  | 5 |  |  |  |
| 9 sync | 9 | 1 | 8 | 3 | 8 | 3 | 1 | 6 |  |  |  |  |  |
| 10 launch+templates | 17 | 25 | 5 | 5 | 3 |  | 18 | 9 |  |  |  |  |  |
| 11 page+frame | 19 | 19 |  | 3 |  |  | 1 | 21 |  | 2 |  | 6 |  |
| 12 app+server | 37 | 36 | 53 | 42 | 67 | 22 | 66 | 90 | 13 | 87 | 6 |  | 2 |
| 13 hooks+cli | 41 | 3 | 4 | 42 | 31 | 5 | 15 | 3 |  | 1 | 2 | 3 |  |

Row 1 is empty: `src/ports/` imports `src/adapters/` once (`src/ports/compose.ts:5` imports `../adapters/node.ts`), and both sit in step 1.

## Import matrix after #2368

The same matrix, measured on `2ea87c766` (2026-11-11). Rows 8 and 9 are empty because `src/shell/` (deleted in #2368) and `src/sync/` (deleted in #2368) no longer exist. Row 12 holds the files #2368 left in `src/` (`src/limits/`, `src/onboard/`, `tailnet-access.ts` and the other root files in its row of "Steps by layer"). The importers that moved into `packages/*/src` are outside this matrix, since the script reads `src/` and `relay/` only.

| from \ to | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 ports-adapters |  | 5 |  | 1 |  |  |  |  |  |  | 4 |  | 3 |
| 2 core |  |  |  | 1 | 3 |  |  |  |  |  | 1 |  | 2 |
| 3 state | 11 | 3 |  |  |  |  |  |  |  |  | 1 |  |  |
| 4 config+policy | 6 | 2 | 3 |  | 2 |  |  |  |  | 1 | 1 |  |  |
| 5 producer | 16 | 12 | 2 | 1 |  | 2 | 2 |  |  |  |  |  |  |
| 6 mirror-relay-app | 13 | 1 | 2 | 3 | 13 |  |  |  |  |  |  |  |  |
| 7 t3 | 26 | 9 |  | 4 | 3 |  |  |  |  | 4 |  |  |  |
| 8 shell |  |  |  |  |  |  |  |  |  |  |  |  |  |
| 9 sync |  |  |  |  |  |  |  |  |  |  |  |  |  |
| 10 launch+templates | 17 | 38 | 6 | 7 | 3 |  | 16 |  |  |  |  | 1 |  |
| 11 page+frame | 28 | 35 |  | 4 |  |  | 1 |  |  | 2 |  | 8 |  |
| 12 app+server | 9 |  | 6 | 2 | 1 | 2 |  |  |  | 2 |  |  | 1 |
| 13 hooks+cli | 44 | 9 | 5 | 44 | 31 | 3 | 14 |  |  | 1 |  | 2 |  |

- backward imports (a cell to the right of the diagonal): 43
- forward imports: 462

## Layer diagram

Arrows point from importer to imported file. Solid arrows show forward imports with 10 or more statements. Dashed red arrows show every backward import with its count (38 in total).

```mermaid
flowchart TB
  S13["13 hooks + cli"]
  S12["12 app + server (HTTP)"]
  S11["11 page + frame"]
  S10["10 launch + templates"]
  S9["9 sync"]
  S8["8 shell"]
  S7["7 t3"]
  S6["6 github-mirror + relay + github-app"]
  S5["5 producer"]
  S4["4 config + policy"]
  S3["3 state"]
  S2["2 core"]
  S1["1 ports-adapters"]

  S13 --> S1
  S13 --> S4
  S13 --> S5
  S13 --> S7
  S12 --> S1
  S12 --> S2
  S12 --> S3
  S12 --> S4
  S12 --> S5
  S12 --> S6
  S12 --> S7
  S12 --> S8
  S12 --> S9
  S12 --> S10
  S11 --> S1
  S11 --> S2
  S11 --> S8
  S10 --> S1
  S10 --> S2
  S10 --> S7
  S9 --> S8
  S8 --> S1
  S8 --> S2
  S8 --> S5
  S8 --> S7
  S7 --> S1
  S7 --> S2
  S6 --> S1
  S6 --> S5
  S5 --> S1
  S5 --> S2
  S3 --> S1

  S2 -.->|2| S13
  S2 -.->|1| S5
  S2 -.->|1| S4
  S3 -.->|1| S5
  S3 -.->|1| S11
  S4 -.->|2| S5
  S4 -.->|1| S8
  S4 -.->|1| S10
  S4 -.->|1| S11
  S5 -.->|2| S6
  S5 -.->|2| S7
  S5 -.->|1| S8
  S7 -.->|4| S8
  S7 -.->|4| S10
  S7 -.->|1| S11
  S8 -.->|5| S10
  S11 -.->|6| S12
  S12 -.->|2| S13
  linkStyle 32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49 stroke:#c00,stroke-width:1.5px
```

## Backward imports

Each row is a real import found by the matrix run. The consequence of each is the same: the lower layer cannot be built or tested without the higher one.

| Importer (step) | Imported (step) | File and import | Count |
|---|---|---|---|
| core (2) | hooks (13) | `src/core/provider-guard.ts` imports `../hooks/ask-gate.js` and `../hooks/goal-stop-cap.js` | 2 |
| core (2) | producer (5) | `src/core/automation.ts` imports `../producer/common/story-state.js` | 1 |
| core (2) | config (4) | `src/core/action-request.ts` imports `../config.js` | 1 |
| core (2) | shell (8) | none found (matrix row 2, column 8 is empty) | 0 |
| state (3) | producer (5) | `src/state/seen-store.ts` imports `./producer/runtime/storage.js` | 1 |
| state (3) | page (11) | `src/state/seen-store.ts` imports `./page/seen-model.js` | 1 |
| config + policy (4) | producer (5) | `src/policy/config-repo.ts` imports `../producer/common/git.js`; `src/policy/repo-file.ts` imports `../producer/picker/async-lookups.js` | 2 |
| config + policy (4) | shell (8), launch (10), page (11) | `src/config/repo-policy.ts` imports `./shell/policy-source.js` and `./context-bundle.js`; `src/config/saved-view.ts` imports `./page/view-ids.js` | 3 |
| producer (5) | github-app (6) | `src/producer/issue-graph/fetch.ts` imports `../../github-app/gh-env.js` and `token-broker.js` | 2 |
| producer (5) | t3 (7) | `src/producer/common/t3db.ts` and `src/producer/picker/push.ts` import `../../t3/db.js` | 2 |
| producer (5) | shell (8) | `src/producer/picker/review-actions.ts` imports `../../shell/action-target.js` | 1 |
| t3 (7) | shell (8) | `src/t3/environment-health.ts` (deleted in #2368), `feed-server.ts` (deleted in #4012), `remote-threads.ts` and `wake.ts` imported `../shell/*` | 4 |
| t3 (7) | launch + templates (10) | `remote-threads.ts` (deleted in chore/docketship-audit-cleanup) imported `../follow-up-model.js`; `thread-index.ts` imports `../launch/ids.js`; `wake.ts` imports `../template-source.js` and `../templates.js` | 4 |
| shell (8) | launch + templates (10) | `packages/hub/src/automation/delivery.ts (deleted in #4459)` and `packages/hub/src/automation/runtime.ts (deleted in #4459)` import `follow-up-model.js`; `packages/agent/src/source/ledger.ts` and `runtime.ts` import `../launch/ledger.js` | 5 |
| page + frame (11) | app + server (12) | `src/page/settings-access-cards.tsx` and `settings-api.ts` import `../tailnet-access.js`; `settings-limits-card.tsx` and `settings-types.ts` import `../limits/store.js` | 6 | (deleted in the v2 cutover)
| app + server (12) | hooks + cli (13) | `src/onboard/init-cli.ts` imports `../cli/args.js`; `src/server/wire-github.ts` (deleted in #2368) imported `../worktree-cleanup-cli.js` | 2 |

Core imports `src/hooks/` for the two provider-guard constants, `src/producer/` for story state, and `src/config/config.ts` for a type. Core imports no file under `src/shell/` (deleted in #2368).

## Step 1: ports-adapters

Adds: the `Ports` record that every other layer uses to reach `gh`, `git`, `fetch`, env, clock and `node:sqlite`, plus the real adapters.

| Item | Detail |
|---|---|
| Contract to earlier steps | None below. Types cross upward: `Ports` at `src/ports/types.ts:128`, `ports()` at `src/ports/index.ts:11`, `RunOptions` at `src/ports/types.ts:9`, `RunResult` at `src/ports/types.ts:33`, `RunError` at `src/ports/types.ts:41`. |
| Runtime schema | None. Port types are TypeScript only. `pnpm lint` (`scripts/lint-io.ts`) bans I/O outside `src/adapters/` by parsing source. |
| Join tests | `tests/unit/lint-io.test.ts` runs the lint over temp trees. `tests/unit/ports/compose.test.ts` (6 cases) covers `createPorts` overrides. `tests/integration/raptor-candidates.test.ts` is the only integration file that imports `src/adapters/`. 106 integration and contract files import `src/ports/` or `src/adapters/`, and `tests/helpers/ports-setup.ts` installs rejecting ports for each. |
| Gap | Yes. No test asserts `runProgram` timeout, `maxBuffer` or `RunError` shape (`modules/ports-adapters.md`, Tests). Real `nodeGitHub` and `nodeEnv` run in no integration test. |

## Step 2: core

Adds: pure derivation of rows, presentation and due automation actions from four snapshots and a clock.

| Item | Detail |
|---|---|
| Contract to earlier steps | None on step 1 (core takes no port). Core types cross upward: `Sources` `src/core/model.ts:509`, `Row` `src/core/model.ts:796`, `GithubSnapshot` `src/core/model.ts:223`, `T3Snapshot` `src/core/model.ts:282`, `LedgerSnapshot` `src/core/model.ts:387`, `PolicySnapshot` `src/core/model.ts:456`, `Health` `src/core/health.ts:18`. |
| Runtime schema | One: `ActionBodySchema` (zod discriminated union on `op`) at `src/core/action-request.ts:48`. Snapshots and `Row` are TypeScript only. |
| Join tests | 56 integration and contract files import core with another layer. Examples at the HTTP boundary: `tests/integration/page-rows.test.ts` (deleted in #2368) (`GET /api/rows over a stub row source`: `lists every non-hidden row with its presentation actions in the core order`) and `tests/integration/role-gate.test.ts` (deleted in #2368) (`POST /api/rows/:subject/actions role checks`: 403 and 200 per role through `ActionBodySchema`). The hub's counterpart is `tests/integration/hub/page-rows.test.ts` (`hub page rows (#2109)`: `serves the display fields of a story row and a PR row`). `tests/unit/core/provider-guard.test.ts` covers the hooks import. |
| Gap | No. Row derivation and action parsing both reach core through HTTP tests. The backward imports of step 2 (see table above) have unit coverage only. |

## Step 3: state

Adds: the `StateStore` interface with memory and SQLite backends, and the JSON-file stores for prefs and seen marks.

| Item | Detail |
|---|---|
| Contract to earlier steps | `StateStore extends KeyValue, RecordSets, ChangeLog, Leases` at `src/ports/state-store.ts:125` (`KeyValue` `src/ports/state-store.ts:31`). The sqlite backend opens `node:sqlite` through step 1 (`ports().state.openDb`, `src/state/sqlite-state-store.ts:29`). |
| Runtime schema | Config side: `stateStore: z.object({ url: z.string().min(1) }).optional()` at `src/config/config.ts:194`. Scheme dispatch throws on an unknown scheme (`src/state/open-state-store.ts:6`). Stored values are JSON text. Prefs files use `z.record(z.string(), z.string())` through `JsonMapStore` (`src/state/json-map-store.ts:9`). |
| Join tests | 21 integration and contract files. `tests/integration/seen-on-store.test.ts` (deleted in #2368) (`the seen record on the state store`: an ack on one bridge shows on another that shares the store; 3 passed). `tests/integration/state-store-config.test.ts` (deleted in #2368) (`a bridge picks its state store`: `stateStore.url "memory:"` starts a synced bridge; an unsupported scheme fails startup without leaking the URL password; 3 passed). `tests/integration/prefs-api.test.ts` (deleted in #2368) (`GET /api/prefs`). `tests/unit/state/state-store.test.ts:7-9` runs one contract over memory and SQLite. |
| Gap | No. `tests/integration/hub/hub-sqlite-state.test.ts` boots the hub on a `sqlite:` store, and the contract test runs on every default run. |

## Step 4: config + policy

Adds: the validated `Config`, the registry, the default config, and the policy resolver that decides merge, risk and roles per repo.

| Item | Detail |
|---|---|
| Contract to earlier steps | `ConfigSchema` at `src/config/config.ts:194` (inferred `Config` passed to every wiring module). `ResolvedPolicy = Record<PolicyKey, ResolvedKey>` at `src/policy/resolver.ts:13`, produced by `resolvePolicy` at `:44`. `GitRunner` and `GitHubPort` from step 1 carry `gh` and `git` calls. `src/policy/viewer.ts` imports `core/action-spec.js` and `core/model.js` (step 2). |
| Runtime schema | Yes for `config.json` (`ConfigSchema`), `local.json` (strict `LocalConfigSchema`, `src/config/local-config.ts:24`), `.github/docketship.yml` (strict `PolicySchema`, `src/policy/keys.ts:7`) and the default config (`DefaultConfigSchema`). No for `projects.json`: `readRegistry` uses `typeof` checks (`src/config/registry.ts:98`). |
| Join tests | 29 integration and contract files. `tests/integration/role-gate.test.ts` (deleted in #2368) (`POST /api/rows/:subject/actions role checks`: `answers 403 to merge for a member and 200 for a maintainer`; 9 passed). `tests/integration/policy-cli.test.ts` (CLI against a fake `gh`, 23 cases per `modules/policy.md`). `tests/integration/brief-policy.test.ts` (`BRIEF-6: the Start brief carries the repo policy line`; 43 passed). `tests/integration/config-blocked.test.ts` (deleted in #2368). |
| Gap | Yes. `rg -n "ConfigRepoConflictError\|commitDefaultConfig\|syncDefaultConfig" tests` returns no match, so the commit and rebase path of `src/policy/config-repo.ts` has no test that names it. `tests/integration/views-api.test.ts:132` (deleted in #2368) built a config-repo fixture, so a view write may have reached it; no assertion on the conflict error exists. `projects.json` has no schema, so a malformed entry reaches `resolvePolicy` as `unknown`. |

## Step 5: producer

Adds: GitHub issue and PR graphs fetched and parsed into `Graph`, `RepoWork` and `WorkGraph`, plus marker, status-comment and story-state logic.

| Item | Detail |
|---|---|
| Contract to earlier steps | `GitHubPort` (step 1) carries `gh api graphql`. Producer imports core types 11 times (`src/producer/issue-graph/schema.ts` and `classify.ts` import `../../core/model.js`). Outputs: `Graph` `src/producer/issue-graph/schema.ts:219`, `RepoWork` `src/producer/pr-graph/fetch.ts:68`, `WorkGraph` `src/producer/work-graph/schema.ts:101`. |
| Runtime schema | Yes at the `gh` boundary: `GraphPageSchema` `src/producer/issue-graph/schema.ts:136`, `PrNodeSchema` `src/producer/pr-graph/fetch.ts:119`, `IssueReadPageSchema` `src/producer/issue-graph/schema.ts:275`. Issue-body markers are parsed by hand (`parseIssueMarker`, `src/producer/common/issue-marker.ts:71`). |
| Join tests | 48 integration and contract files. `tests/integration/marker-sync-bridge.test.ts` (deleted in #2368) (markers that disagree with their issue state get fixed). `tests/integration/github-freshness.test.ts` (deleted in #2368) (`a GitHub change reaches its row within 30 s of the webhook`). `tests/integration/write-readback.test.ts` (deleted in #2368) (`a GitHub-writing action shows the row read back from GitHub`). `tests/integration/work-graph-rows.test.ts` (deleted in #2368). Unit: `tests/unit/producer/issue-graph/fetch.test.ts` feeds recorded GraphQL JSON. |
| Gap | No. Each parse has a recorded-JSON unit test and the freshness and write-readback tests carried the parsed output to a row over HTTP before #2368 deleted them. |

## Step 6: github-mirror + relay + github-app

Adds: webhook deliveries through the Cloudflare relay into a `DeliverySink`, the GitHub App token broker, and the mirror store that holds issues and PRs as the hub reads them.

| Item | Detail |
|---|---|
| Contract to earlier steps | `DeliverySink` at `src/ports/deliveries.ts:21` (step 5) is the output of `createRelaySource`. `MirrorStore` at `src/github-mirror/store.ts:5` and `WebhookEvent` at `src/github-mirror/types.ts:90`. `mirrorStateFromGraph` (`src/github-mirror/adapters/picker.ts:377`) and `mirrorStateFromWork` (`src/github-mirror/adapters/picker.ts:392`) take step 5's `Graph` and `RepoWorkHeld`. `createStateStoreMirrorStore` (`src/github-mirror/state-store-mirror.ts:45`) implements `MirrorStore` over `StateStore` (`src/github-mirror/state-store-mirror.ts:8`, step 3). |
| Runtime schema | Yes on the wire: relay `FrameSchema` at `src/github-app/relay-source.ts:57`; relay request bodies `WebhookBody` and `SessionBody` (zod, `relay/src/index.ts`). No for `WebhookEvent.payload`, which is unknown JSON reduced by `webhookState` (`src/github-mirror/webhook.ts:13`). |
| Join tests | 1 direct: `tests/integration/relay-bridge.test.ts` (`relay-login, the relay and the relay source together`: signs a bridge in through the device flow and streams only deliveries for repos in its installations; 2 passed). Through `startServer`: `tests/integration/server-github-app.test.ts` (deleted in #2368) (`startServer githubApp`), `tests/integration/relay.test.ts` (Miniflare relay over HTTP and WebSocket), `tests/integration/github-freshness.test.ts` (deleted in #2368). |
| Gap | Yes. `rg -l "github-mirror" tests/integration` returns no file. The mirror router and reducers (`router.test.ts`, `reduce*.test.ts`) run as unit tests only; no integration test sends a relay frame through the mirror to a row. |

## Step 7: t3

Adds: the client for T3 Code (HTTP, WebSocket RPC, SQLite reads, files, feed) that launches, settles and reads threads.

| Item | Detail |
|---|---|
| Contract to earlier steps | `T3Client` at `src/t3/client.ts:92`, `createT3Client` `:155`. `LaunchThreadInput` at `src/t3/rpc.ts:261`. Uses `T3Port.fetch` (`src/t3/rpc.ts:492`) and `T3Port.openDb` (`src/t3/db.ts:24`) from step 1, and core row types (10 imports). |
| Runtime schema | Yes for HTTP (zod, `src/t3/client.ts:14-83`) and RPC (Effect `Schema`, `src/t3/rpc.ts:123-165`). The SQLite row type `T3Rows` (`src/t3/db.ts:8`) is TypeScript only. Two of four T3 files are validated (`runtime-url.ts:9`, `provider-cache.ts:38`). |
| Join tests | 22 integration and contract files. `tests/integration/t3-client.test.ts` (`T3 client`: `refuses a server on another protocol version, naming both`; `turns a 200 ticket response with the wrong shape into a T3Error naming the mismatch`; 15 passed). `tests/integration/t3-request-deadline.test.ts` (`the deadline on every T3 request (#860)`). `tests/contract/t3.contract.test.ts`, `t3-contract-replay.test.ts`, `t3-contract-record.test.ts`, `model-table.contract.test.ts` replay recorded T3 responses. |
| Gap | Yes. The contract tests cover 6 of 28 T3 calls (`modules/t3.md`, Tests). The other 22 calls are checked against shapes the repo's own fixtures define. |

## Step 8: shell

Adds: the sources and automation runtime that read GitHub, T3, the ledger and policy, call core to derive rows, and send messages and merges.

| Item | Detail |
|---|---|
| Contract to earlier steps | `AutomationRuntimeDeps` at `packages/hub/src/automation/runtime.ts:20 (deleted in #4459)` (38 fields, 28 optional). Shell fills the four core snapshots (`src/core/model.ts:178,223,288,318`) from producer output (39 imports), t3 (6) and ports (28). `ActionTarget` at `packages/hub/src/rows/action-target.ts:27`. |
| Runtime schema | One: `LaunchRecordSchema` (`src/core/model.ts:993`) on ledger rows. The dependency bag and the snapshot builders have none. |
| Join tests | 46 integration and contract files. `tests/integration/automation-runtime.test.ts` (deleted in #2368) (`(#998) settles a silent nudged story and writes needs-review`). `tests/integration/page-rows.test.ts` (deleted in #2368). `tests/integration/thread-rows.test.ts` (deleted in #2368). The hub's counterparts are `tests/integration/hub/automation-delivery.test.ts` (`the hub delivery module (docketship#2306)`) and `tests/integration/hub/page-rows.test.ts`. `tests/unit/shell/runtime-derive.test.ts` builds `createAutomationRuntime` with fake snapshots. |
| Gap | No. The runtime is reached over HTTP with a fake GitHub, a fake T3 and a fake clock. The 4 `t3` to `shell` imports are listed under backward imports. |

## Step 9: sync (deleted in #2368)

Adds: nothing now. `src/sync/` (deleted in #2368) held the lease that let one bridge read GitHub and T3 and publish to the state store while follower bridges read from it. The hub reads GitHub, and each agent reports its machine's T3 threads to the hub over `/agent-link` ([modules/hub.md](modules/hub.md), [modules/agent.md](modules/agent.md)).

## Step 10: launch + templates

Adds: the starter that registers a T3 project, places a worktree, renders the brief and launches the thread, plus the launch ledger and start queue.

| Item | Detail |
|---|---|
| Contract to earlier steps | `Launch` at `src/launch/launch-spec.ts:11`. `StarterDeps` at `src/launch/start.ts:59`. `LaunchThreadInput` at `src/t3/rpc.ts:261` (step 7, 18 imports of t3). `ActionTarget` at `packages/hub/src/rows/action-target.ts:27` is the brief's input (step 8). `ModelPolicy` from step 4 selects the model. |
| Runtime schema | Yes for stored records: `SharedLaunchSchema`, `SharedAutomationSchema`, `ChangeSchema` (`src/launch/shared-ledger.ts:56`), and the start queue's `RecordSchema` (`src/launch/shared-start-queue.ts:9`). The launch args go through `readLaunchArgs(args: unknown)` (`src/launch/start.ts:188`), a hand narrowing. The brief variables are untyped strings. |
| Join tests | 49 integration and contract files. `tests/integration/start-worktree.test.ts` (deleted in #2368) (`creating an option worktree, end to end through the start op of /api/rows/:subject/actions`). `tests/integration/launch-model.test.ts` (deleted in #2368) (`launches the modelSelection and runtimeMode in the request body`). `tests/integration/brief-policy.test.ts` (43 passed, run above). `tests/integration/brief-template-sources.test.ts`. `tests/unit/brief-templates.test.ts` compares 19 golden files byte for byte. |
| Gap | Yes. `modules/templates.md` (Tests): no test checks that every `{{name}}` in a packaged template is supplied by every caller. A missing variable throws on the first render of that path. |

## Step 11: page + frame

Adds: the browser page (React) and the frame kiosk server, both clients of the hub's HTTP API.

| Item | Detail |
|---|---|
| Contract to earlier steps | `PageRowsPayload` at `src/core/page-rows-types.ts:151` (step 8) is the body type the page assumes. `ActArgs` and `ActResponse` at `src/page/page-state.ts:66,99`. Page imports core types (19) and shell types (21), and uses `src/adapters/browser.ts` (step 1). |
| Runtime schema | No for the page: `JSON.parse(event.data) as PageRowsPayload` at `src/page/api.ts:88` and `as PageRowsDiff` at `:92`, and `parsed as unknown as PageRowsPayload` at `src/page/payload-cache.ts:56`. Frame uses hand guards (`isRowsBody`, `isActivityBody`, `isSupplyBody`, `isTokensBody` in `src/frame/serve.ts`). |
| Join tests | 5 integration files import page or frame with another layer. `tests/integration/frame-serve.test.ts` (`the frame listener`: `serves content types the frame WebView needs`) runs the frame against a fake server on a real port. `tests/integration/frame-hub-rows.test.ts` (`the frame reads only the hub (#2113, #2364)`) and `tests/integration/hub/frame-endpoints.test.ts` (`the hub accepts samples and serves the frame endpoints (#2364)`) cover the frame's reads from the hub. `tests/integration/frame-supply.test.ts` (deleted in #2368) (`GET /api/frame/supply`). `tests/integration/page-routes.test.ts` (deleted in #2368) (`page routes`: `serves the page shell for a known project`); its counterpart is `tests/integration/hub/hub-page.test.ts` (`the page the hub serves (#2358)`). Unit tests drive the real `api` against a stubbed `fetch`: `tests/unit/api.test.ts`, `page-stream-reconnect.test.ts`. |
| Gap | Yes. `tests/integration/hub/page-reads-hub.test.ts` (`the page client reads the hub (#2113)`) sends a real hub `/api/rows` body into the page's `createHubReads`, but the page casts the body with `as`, so no check at runtime can fail on a missing field. The two sides share a TypeScript type only. |

## Step 12: app + server (HTTP) (deleted in #2368)

Adds: nothing under `src/` now. `src/app/` (deleted in #2368) and `src/server/` (deleted in #2368) held the Hono routes, the server wiring and the listener that turned every earlier layer into the bridge's HTTP API. The hub serves `/api` through its Feathers services (`packages/hub/src/app.ts`) and describes them in `packages/hub/openapi.yaml`; `tests/integration/hub/hub-openapi.test.ts` checks that file against the generated spec byte for byte ([modules/hub.md](modules/hub.md)).

## Step 13: hooks + cli

Adds: the `docketship` binary, its subcommands, and the Claude Code hooks that call the hub.

| Item | Detail |
|---|---|
| Contract to earlier steps | `CliCommand` at `src/cli/commands.ts:9`, command table `COMMANDS`. Hook stdin: `JSON.parse(io.readStdin()) as AskGateInput` at `src/hooks/ask-gate.ts:104` and `as StopHookInput` at `src/hooks/goal-stop-cap.ts:365`. Hook to hub: `POST /api/limits/budget:turn` checked by `TurnAnswerSchema` at `src/budget/story-budget.ts:349`. CLI handlers import config (42), producer (31) and ports (41). |
| Runtime schema | Hub answer: yes (`TurnAnswerSchema`). Hook stdin and transcript lines: no (casts at `ask-gate.ts:292`, `goal-stop-cap.ts:366`, `stop-transcript.ts:55`). |
| Join tests | 14 integration files import cli or hooks with another layer. `tests/integration/story-budget.test.ts` (deleted in #2368) (`story turn count for a thread with no Stop hook (docketship#1097)`: the Stop hook posts turns to `/api/limits/budget:turn`; 8 passed). Its counterpart is `tests/integration/hub/budget-turn.test.ts` (`hub POST /api/limits/budget:turn (docketship#2363)`). `tests/integration/policy-cli.test.ts`, `audit-cli.test.ts`, `threads-cli.test.ts` (`flags each thread against its own repo stall_limit`), `hooks-install.test.ts`, `cli-bundle.test.ts`. |
| Gap | Yes. `modules/cli.md`: `src/hooks/hook-cli.ts` has no importing test. No test feeds Claude Code's real PreToolUse JSON to `askGateMain`; `tests/unit/ask-gate.test.ts` builds the input in the test. |

## Summary table

"Direct join files" counts integration and contract files that import the step's layer and at least one other mapped layer by a direct `import` or `from`, without following helper files. The count for step 1 is explained in its section.

| Step | Layer | Direct join files | Gap |
|---|---|---|---|
| 1 | ports-adapters | 1 (real adapters); 106 import ports | yes |
| 2 | core | 56 | no |
| 3 | state | 21 | yes |
| 4 | config + policy | 29 | yes |
| 5 | producer | 48 | no |
| 6 | github-mirror + relay + github-app | 1 (relay-bridge); 3 more through `startServer` | yes |
| 7 | t3 | 22 | yes |
| 8 | shell | 46 | no |
| 9 | sync (deleted in #2368) | n/a | n/a |
| 10 | launch + templates | 49 | yes |
| 11 | page + frame | 5 | yes |
| 12 | app + server (deleted in #2368) | n/a | n/a |
| 13 | hooks + cli | 14 | yes |

## Integration tests run for this document

Each file ran alone with `pnpm exec vitest run --maxWorkers=2 <file>`. Nine files ran (one over the cap of 8).

| File | Count line |
|---|---|
| `tests/integration/seen-on-store.test.ts` (deleted in #2368) | Tests  3 passed (3) |
| `tests/integration/state-store-config.test.ts` (deleted in #2368) | Tests  3 passed (3) |
| `tests/integration/role-gate.test.ts` (deleted in #2368) | Tests  9 passed (9) |
| `tests/integration/relay-bridge.test.ts` | Tests  2 passed (2) |
| `tests/integration/t3-client.test.ts` | Tests  15 passed (15) |
| `tests/integration/synced-bridges.test.ts` (deleted in #2368) | Tests  22 passed (22) |
| `tests/integration/brief-policy.test.ts` | Tests  43 passed (43) |
| `tests/integration/openapi-routes.test.ts` (deleted in #2368) | Tests  2 passed (2) |
| `tests/integration/story-budget.test.ts` (deleted in #2368) | Tests  8 passed (8) |

## Integration tests to write

Ordered by step. Each test drives the named boundary and asserts the named observable.

| Step | Test to write | Boundary | Done when |
|---|---|---|---|
| 1 | Real `runProgram` against a script that sleeps past `timeoutMs`, and one that prints past `maxBuffer` | `src/adapters/process.ts:9` with real child processes | The call rejects with a `RunError` that names the timeout, and a second `RunError` that names the buffer limit. |
| 6 | Relay frame through `createRelaySource` into the mirror router and out as a row | `startHubServer` (`packages/hub/src/serve.ts:359`) with a fake relay socket | A `delivery` frame for an issue edit changes the row text with no `gh` read. |
| 7 | Replay recorded responses for the 22 T3 calls that have no contract test | `tests/contract/` | Each call's response parses with the zod or Effect schema the client uses. |
| 10 | Render every packaged template with each caller's variable set | `tests/unit/brief-templates.test.ts` extension | Each `{{name}}` has a value from each caller, or the test names the template and variable. |
| 11 | Real `/api/rows` and `/api/rows/stream` bodies from `startHubServer` parsed by the page's `api` | `src/page/api.ts` against a real hub socket | The page's `PageRowsPayload` accepts the body, and a body with a missing field fails the check. |
| 13 | A recorded Claude Code PreToolUse and Stop payload piped to `docketship hook ask-gate` and `goal-stop-cap` | CLI subprocess through `src/hooks/hook-cli.ts` | Stdout carries the `permissionDecision` or `{"continue": false}` JSON and the exit code is 0. |
