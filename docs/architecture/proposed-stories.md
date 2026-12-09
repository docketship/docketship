# Proposed stories from the architecture review

These are the stories Claude would file after James's walkthrough of this map, in the order Claude would build them. None is filed yet except #1823 and #1825. James approves, drops or reorders each one; a story with no `approved` label does not start.

Claude wrote the stories against the per-machine bridge layout. #2368 deleted both bridges, and the hub (`packages/hub`) built stories 2 and 7: `packages/hub/src/app.ts:602-606` renders every error as one Feathers error body, and `packages/hub/src/app.ts:285` checks a bearer token on every `/api` call.

The order follows one rule: first the edges that every layout in [topology.md](topology.md) needs, then deletions that the edges make safe, then the test pruning those edges allow.

## 1. Edges every layout needs

| # | Story | Source | Size |
|---:|---|---|---|
| 1 | The four CLIs that open `picker.db` (`audit`, `audit-daily`, `explain`, `row-log audit`) and the `mirror` CLI that opens the state store read through hub HTTP routes, and `packages/hub/openapi.yaml` lists those routes | [data-inventory.md](data-inventory.md), its "Direct access" section | Standard |
| 2 | Every hub route answers errors in one envelope, and the error middleware turns an unmapped throw into that envelope (built in the hub: `packages/hub/src/app.ts:602-606`) | [modules/hub.md](modules/hub.md), Outputs | Standard |
| 3 | A zod-free vocabulary module holds `LAUNCH_OPS`, section ids and state codes; the page imports it in place of `core/model.ts` | [modules/page.md](modules/page.md), [derivation-pipeline.md](derivation-pipeline.md); 1.0 review item 14 | Standard |
| 4 | `Presentation` carries `stateCode`, `actor` and `urgent`, and the page reads them in place of the 25 decisions it re-derives | [client-api-usage.md](client-api-usage.md); 1.0 review item 13 | Complex |
| 5 | The page validates `GET /api/rows`, the SSE frames and the action response with one bundle-safe schema | [client-api-usage.md](client-api-usage.md) (32 casts) | Standard |
| 6 | Stored values carry a schema version, and one `ChangeSchema` replaces the five copies | [modules/state.md](modules/state.md), clarity item 4 | Standard |
| 7 | The hub checks a bearer token on every `/api` route (built in the hub: `packages/hub/src/app.ts:285`, `packages/hub/src/auth.ts`) | [modules/hub.md](modules/hub.md), Inputs | Standard |

## 2. Topology (after James picks A, B, C or D)

| # | Story | Source |
|---:|---|---|
| 8 | the agent link contract (a zod message union over one agent-initiated WebSocket, documented in AsyncAPI) specifies hub-to-agent traffic for layout B | [topology.md](topology.md) |

## 3. Deletions

| # | Story | Source | Est. lines |
|---:|---|---|---:|
| 9 | #1825: seven producer exports with no caller | [lean-down.md](lean-down.md) rows 2, 4 | 545 (PR #1828) |
| 10 | The work-graph thread branch (`threads: []`) and `Classified.lane` go | [lean-down.md](lean-down.md) rows 3, 13 | 100 |
| 11 | The mirror router's unwired `backfill` path goes (#2013 removed the router's `backfill` option and `bootstrapIfEmpty`; [lean-down.md](lean-down.md) row 5 lists the rest) | [lean-down.md](lean-down.md) row 5 | 44 |
| 12 | `ladder-migrate`, `migrate-overrides`, `derive-p90` and `push-timing` subcommands go after James confirms no machine still needs them | [modules/cli.md](modules/cli.md) | 600 |
| 13 | One source file for the thread-ending grammar generates the 10 copies, and `wake.md` stops resending the rules | [t3-boundary.md](t3-boundary.md); 1.0 review item 17 | 30 plus goldens |

## 4. Tests

| # | Story | Source | Est. test lines |
|---:|---|---|---:|
| 14 | The 13 unit files whose subject has a same-name integration test go | [tests.md](tests.md), pruning step 2 | 2,198 |
| 15 | The 28 unit files whose subject an integration file already imports fold into those integration files | [tests.md](tests.md), pruning step 3 | 3,670 |
| 16 | Tests title the behavior and keep the issue number in a comment; a lint fails on a `#NNN` title and on a raw `setTimeout` sleep | [tests.md](tests.md), "Rules to add to the suite" | 0 |
| 17 | One join test per composition step that has a gap (steps 1, 3, 4, 6, 7, 9 to 13) | [composition.md](composition.md), "Integration tests to write" | adds |

## Questions for James

- Which layout in [topology.md](topology.md): A, B, C or D.
- Whether story 4 lands before or after the layout choice. Claude recommends before: the page then reads server fields, whichever process serves them.
- Whether the four one-off subcommands in story 12 still run anywhere.
