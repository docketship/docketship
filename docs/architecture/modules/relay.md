# relay: a Cloudflare Worker that receives the shared GitHub App's webhooks and streams them to every signed-in bridge

Paths: `relay/src/`, `relay/wrangler.jsonc`, `relay/pulumi/`
Size: 581 source lines in 5 files (`relay/src`), plus 152 lines in 4 Pulumi files; tests 1 unit file (`relay/pulumi/tests/relay-stack.test.ts`, 8 cases), 2 integration files (`tests/integration/relay.test.ts` 38 cases, `tests/integration/relay-bridge.test.ts` 2 cases), 0 contract files.

## Inputs

| Input | Format | Entry point |
|---|---|---|
| `POST /github/webhook` from GitHub | Raw JSON body; headers `X-Hub-Signature-256`, `X-GitHub-Event`, `X-GitHub-Delivery`. Parsed by `WebhookBody` (zod) | `relay/src/index.ts:326` (Worker, signature check), `relay/src/index.ts:104` (Durable Object) |
| `POST /session` from a bridge | JSON `{ githubToken, refreshToken? }`, zod `SessionBody` | `relay/src/index.ts:333`, handler `relay/src/index.ts:138` |
| `GET /bridge` from a bridge | WebSocket upgrade, `Authorization: Bearer <session>`, optional `?after=<delivery id>` | `relay/src/index.ts:334`, handler `relay/src/index.ts:165` |
| `GET /health` from an uptime checker | No body, no auth. Answers `{ ok, name, version, now, storage }`; 200, or 503 when the storage probe throws | `relay/src/index.ts:385` (Worker), `relay/src/index.ts:127` (probe in the `health` Durable Object) |
| WebSocket text frame `ping` from a bridge | Plain text | `relay/src/index.ts:114` (`setWebSocketAutoResponse`, answers `pong` without waking the object) |
| Env bindings | `Env`: `RELAY`, `WEBHOOK_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `RESYNC_INTERVAL_MS?` | `relay/src/index.ts:29` |
| Durable Object alarm | Hourly timer | `relay/src/index.ts:200` |
| GitHub REST replies | zod `CheckedToken`, `Installations`, `InstallationRepos` | `relay/src/github.ts:13-15` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| `202` to GitHub for every accepted delivery, `401` for a bad signature, `400` for a missing `X-GitHub-Delivery` | Empty body or `{ error }` | `relay/src/index.ts:135`, `:329`, `:113` |
| `201 { session, login }` to a bridge | JSON; `session` is 64 hex characters | `relay/src/index.ts:162` |
| `101` WebSocket to a bridge, then a `ready` frame and `delivery` frames | JSON text frames; built by `deliveryFrame` | `relay/src/index.ts:192`, `relay/src/frame.ts:28` |
| WebSocket close codes `4401` (GitHub rejected the stored token) and `4000` (repo set may have changed) | Close code plus reason string | `relay/src/index.ts:46-47`, `:182`, `:106`, `:201` |
| `POST https://api.github.com/applications/{client_id}/token` | Basic auth with client id and secret | `relay/src/github.ts:32` |
| `GET https://api.github.com/user/installations` and `/user/installations/{id}/repositories` | Bearer user token, 100 per page | `relay/src/github.ts:55-59` |
| SQLite rows in the Durable Object: `deliveries`, `sessions`, `uncovered_logged` | DDL in `relay/src/schema.ts:4-15` | `relay/src/index.ts:151`, `:251` |
| Workers Logs lines (`console.error`, `console.warn`) | Text | `relay/src/index.ts:147`, `:292` |
| Cloudflare resources (Worker script, custom domain) | Pulumi program | `relay/pulumi/relay-stack.ts:41` |

## Formats

| Type | Defined | Runtime schema at the boundary |
|---|---|---|
| `Delivery`, `LoggedDelivery` (relay side) | `relay/src/frame.ts:5`, `:17` | Not a zod schema; `WebhookBody` in `relay/src/index.ts:60` checks the inbound payload |
| `Delivery` (bridge side) | `src/ports/deliveries.ts:6` | The bridge checks frames with `FrameSchema` at `src/github-app/relay-source.ts:57` |
| `ready` and `delivery` frame | Written by `relay/src/index.ts:192` and `relay/src/frame.ts:32`; read by `relay-source.ts:57` | Frame producer has no schema; the consumer does. A frame shape change breaks only at runtime |
| `state` patch | `webhookState` in `src/github-mirror/webhook.ts:13`, called at `relay/src/index.ts:116` | None in the relay; the mirror reducers validate it (`src/github-mirror/reduce.ts:20`) |
| `Env` | `relay/src/index.ts:29` | None; `scripts/check-relay-config.ts` checks `wrangler.jsonc` before deploy (`package.json:33`) |

`Delivery` is defined twice (relay `frame.ts:5`, bridge `deliveries.ts:6`). The bridge copy adds `related` and the relay copy has no `related`. The two copies are kept equal by hand.

## Depends on, used by

- Imports from: `hono`, `zod`, `cloudflare:workers`, and one bridge file, `src/github-mirror/webhook.ts` (`relay/src/index.ts:27`).
- Imported by: no bridge module imports `relay/src`. `tests/integration/relay.test.ts:9` imports `relay/src/frame.ts` and `relay/src/schema.ts`. The bridge reaches the relay only over HTTP and WebSocket (`src/github-app/relay-source.ts`, `relay-login.ts`, `relay-session.ts`).

## Documented

| File | Matches the code? |
|---|---|
| `reqts/live-7-relay.md` | Partly. Lines 33-36 describe a refresh on GitHub 401; the code never refreshes (`relay/src/index.ts:220-228`). Line 41 omits the `state` field of the `delivery` frame (`relay/src/frame.ts:38-40`). Line 57 lists `deliveries` with five columns; `relay/src/schema.ts:6` has nine (`pr`, `issue`, `updated_at`, `state` added). Line 57 also says the bridge's `Delivery` is `{ id, repo }`; it now carries `pr`, `issue`, `updatedAt`, `related`, `event`, `state` (`src/ports/deliveries.ts:6-19`) |
| `reqts/live-7-relay-pulumi.md`, `relay/pulumi/README.md` | Not checked line by line; `COMPATIBILITY_DATE` matches `wrangler.jsonc:5` (both `2026-10-01`) |
| `reqts/live-1a-deliveries.md` | Describes the bridge `DeliverySource` interface, still at `src/ports/deliveries.ts:27` |
| `docs/architecture/openapi/relay.yaml` | New; enumerates the three routes |

## Clarity

Grade 4.

- Hits: one file of 336 lines holds the Worker, the Durable Object, the zod schemas, the SQL calls and the session logic (`relay/src/index.ts`). The class has 14 private members.
- Hits: four `HAS_*_COLUMN` and `ADD_*_COLUMN` migrations run in the constructor on every cold start (`relay/src/index.ts:87-90`, `relay/src/schema.ts:17-29`).
- Hits: `refresh_token` column is always written `null` (`relay/src/index.ts:162`) and read back unused (`:80`); `SessionBody.refreshToken` is accepted and dropped (`:62`).
- Hits: the comment at `src/github-app/relay-source.ts:279` says the relay keeps five sessions per user; `SESSIONS_PER_USER` is 25 (`relay/src/index.ts:54`).
- Hits: `state` is typed `unknown` on `Delivery` (`relay/src/frame.ts:5`) and stored as a JSON string (`relay/src/index.ts:260`).
- Hits: the relay imports `../../src/github-mirror/webhook.js`, so a bridge-side edit changes the deployed Worker bundle (`relay/src/index.ts:27`).

## Tests

- Boundary: `tests/integration/relay.test.ts` builds `relay/src/index.ts` with esbuild and runs it in Miniflare with a fake GitHub (`tests/helpers/relay-harness.ts:1`). It calls `POST /session`, `POST /github/webhook` and `GET /bridge` over HTTP and WebSocket. 38 cases, no mock call counts.
- Boundary: `tests/integration/relay-bridge.test.ts` runs the real `createRelaySource` against that Miniflare relay (2 cases).
- Internals: `tests/integration/relay.test.ts:694-760` runs the SQL constants from `relay/src/schema.ts` in `node:sqlite` (prune plan, claim, column migrations). These pin statements, not routes.
- Infra: `relay/pulumi/tests/relay-stack.test.ts` mocks Pulumi resources (8 cases). `tests/integration/relay-deploy-guard.test.ts` checks the deploy guard.
- Prune candidates: none. The column migration cases (`relay.test.ts:718-760`) go when the migrations go.

## Lean-down

| Candidate | Evidence | Blocker |
|---|---|---|
| `sessions.refresh_token` column and `SessionBody.refreshToken` | Written `null` at `relay/src/index.ts:162`; the only reader is `SessionRow` at `:80` | Older bridges may still send `refreshToken` (`:62`); dropping the column needs a Durable Object migration |
| `HAS_*`/`ADD_*` column migrations (`relay/src/schema.ts:17-29`) | Retention is 7 days (`relay/src/index.ts:38`); a table older than that has no rows with the old shape | A relay never redeployed since before #1124 still has the old table; confirm the deployed table has all columns |
| `visibleRepos` wrapper (`relay/src/index.ts:269`) | Calls `listRepos` and nothing else | None |

## Questions for James

- Should the relay stop importing `src/github-mirror/webhook.ts` and own a copy, so a bridge refactor cannot change the deployed Worker?
- Is the deployed relay's `deliveries` table known to have all nine columns, so the four migrations can go?
