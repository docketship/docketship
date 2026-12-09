# github-app: the hub's client for the relay (webhook deliveries in) and the source of GitHub tokens (App installation or user) for `gh` reads

Paths: `src/github-app/`
Size: 1,228 source lines in 9 files; tests 11 unit files (`tests/unit/github-app/`), 1 integration file that drives it (`tests/integration/relay-bridge.test.ts`), 0 contract files.

The directory holds two jobs that share no code except `setup.ts` imports: relay client (`relay-source.ts`, `relay-deliveries.ts`, `relay-login.ts`, `relay-session.ts`) and token supply (`token-broker.ts`, `jwt.ts`, `gh-env.ts`, `setup.ts`, `user-token-store.ts`).

## Inputs

| Input | Format | Entry point |
|---|---|---|
| WebSocket text frames from the relay (`ready`, `delivery`, `pong`) | zod `FrameSchema`, `src/github-app/relay-source.ts:57` | `src/github-app/relay-source.ts:142` (`handleFrame`) |
| WebSocket close codes `4401`, `4000`, `1006` | Number | `src/github-app/relay-source.ts:14-19`, `:286` |
| `config.relay` (`url`, `clientId`, `sessionPath`) | zod in `src/config/config.ts:162` | `src/github-app/relay-deliveries.ts:60` |
| `config.githubApp` (`appId`, `privateKeyPath`) | zod in `src/config/config.ts` | `src/github-app/setup.ts:36` |
| Session file at `relay.sessionPath` | Plain text, one line, mode 600 | `src/github-app/relay-deliveries.ts:31` |
| User token file `github-user-token.json` | zod `RecordSchema`, `src/github-app/user-token-store.ts:10` | `src/github-app/user-token-store.ts:22` |
| App private key PEM file | PEM text | `src/github-app/setup.ts:40` |
| GitHub device flow and token endpoints | zod replies in `relay-login.ts` and `token-broker.ts:231` | `src/github-app/relay-login.ts:15-16`, `src/github-app/token-broker.ts:207` |
| CLI `docketship relay-login [--config]` | argv | `src/cli/commands.ts:33` |
| Callers asking for a token | `tokenFor(repo)`, `cachedTokenFor(repo)` | `src/github-app/token-broker.ts:27` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| `sink.connected(repos)` and `sink.delivery({ id, repo, pr?, issue?, updatedAt?, event?, state? })` | `DeliverySink`, `src/ports/deliveries.ts:21` | `src/github-app/relay-source.ts:173`, `:178` |
| WebSocket `GET <relay>/bridge` with `Authorization: Bearer <session>` and `?after=<id>` | URL built by `bridgeUrl` | `src/github-app/relay-source.ts:103`, `:341` |
| `GET <relay>/bridge` probe after a close with no `ready` | HTTP, 10 s timeout | `src/github-app/relay-source.ts:265` |
| `POST <relay>/session` | JSON `{ githubToken }` | `src/github-app/relay-login.ts:141`, `src/github-app/relay-session.ts:85` |
| Session file write (temp file then rename, mode 600) | Text | `src/github-app/relay-session.ts:23` |
| `POST https://github.com/login/oauth/access_token` (refresh) | Form-encoded | `src/github-app/token-broker.ts:273` |
| `GET /app/installations`, `POST /app/installations/{id}/access_tokens` on `api.github.com` | App JWT bearer, zod `InstallationsSchema`, `MintSchema` | `src/github-app/token-broker.ts:110`, `:121` |
| `GET /user/installations` and `/user/installations/{id}/repositories` | User token bearer | none: `createUserTokenBroker` in `src/github-app/token-broker.ts` made them (deleted in chore/docketship-audit-cleanup) |
| Child-process environment with `GH_TOKEN` set | `NodeJS.ProcessEnv` or `undefined` | `src/github-app/gh-env.ts:7` |
| Log lines | Text via `log` seam | `src/github-app/relay-source.ts:153` and others |

## Formats

| Type | Defined | Runtime schema at the boundary |
|---|---|---|
| Relay frame | `FrameSchema`, `relay-source.ts:57` | Yes (zod); a bad frame is logged and dropped (`:157-160`) |
| `Delivery` | `src/ports/deliveries.ts:6`; relay twin at `relay/src/frame.ts:5` | Frame side yes; type defined twice |
| `UserTokenRecord`, `UserTokenStore` | `token-broker.ts:184`, `:190`; schema at `user-token-store.ts:10` | Yes on file read |
| Session string | Opaque, 64 hex characters from the relay | `SessionSchema` in `relay-login.ts` and `relay-session.ts` |
| `TokenBroker` | `token-broker.ts:27` | Interface only |
| Relay close codes | Constants at `relay-source.ts:15`, `:17`; relay constants at `relay/src/index.ts:55-56` | None; two copies of the numbers |

## Depends on, used by

- Imports from: `src/ports`, `src/producer/runtime` (clock, deliveries), `src/config/config.ts`, `src/state/json-file.ts`, `src/util/errors.ts`.
- Imported by (from `/usr/bin/grep -rlE "github-app/[a-z-]+\.(js|ts)'" src packages/*/src`): `src/producer/issue-graph/fetch.ts`, `src/cli/commands.ts`, `src/onboard/service.ts`, `src/onboard/steps.ts`, and in `packages/hub/src`: `serve-live.ts`, `github.ts`, `sandbox.ts`, `serve.ts`, `cli-main.ts`, `hub-relay.ts`.

## Documented

| File | Matches the code? |
|---|---|
| `reqts/live-7-relay.md` "Bridge side" | Partly; see the drift list in `relay.md` |
| `reqts/github-app-read-token.md` | Not read line by line |
| `reqts/live-159-user-token-reads.md` | Not read line by line |
| Code comment `relay-source.ts:265` | Drifted: says five sessions per user; the relay keeps 25 (`relay/src/index.ts:54`) |

## Clarity

Grade 3.

- Hits: the directory name covers two jobs. A reader looking for "how the hub hears GitHub" opens `token-broker.ts` (378 lines) by mistake.
- Hits: `token-broker.ts` holds the installation broker (`:81`), the user-token store types (`:184`), the refresh call (`:221`) and the user broker (`:257`) in one file.
- Hits: `relay-source.ts` is 355 lines with one closure `connect` of about 240 lines holding 12 mutable variables (`:116-133`).
- Hits: `import { errorMessage }` sits mid-file after the other imports in 117 files of `src` (in this directory: six, for example `relay-source.ts:13`).
- Hits: Node 22 and Node 24 differ in WebSocket close reporting, handled inside `nodeSocket` (`relay-source.ts:83-92`).
- Hits: `startGhReadBroker` (deleted in chore/docketship-audit-cleanup) returned a `kind: 'app'` or `'user'` broker, and `kind` decides what the hub accepts: `createHubGithub` throws unless the broker is an `app` broker (`token-broker.ts:28`, `packages/hub/src/github.ts:332`; the sync lease check at `src/sync/synced-github-reader.ts:30` (deleted in #2368) also read it).

## Tests

- Boundary: `tests/integration/relay-bridge.test.ts` runs `createRelaySource` against a real Miniflare relay (2 cases).
- Boundary with port fakes: `relay-source.test.ts` (48 cases) drives the source through `RelaySocket` and a fake clock; `relay-login.test.ts` (29) and `user-token-broker.test.ts` (13) drive the flows through injected `fetch`.
- Internals: no `toHaveBeenCalled` or spy calls in `tests/unit/github-app/` (`/usr/bin/grep -cE "toHaveBeenCalled|vi.spyOn"` returned 0 for all 11 files).
- `read-sites.test.ts` (11 cases) pins which read sites pass an env. It tests a list of call sites, not behavior, and moves whenever a read site is added.
- Prune candidates: `read-sites.test.ts` (tests a call-site inventory); `jwt.test.ts` (3 cases) stays, since it checks the RS256 signature.

## Lean-down

| Candidate | Evidence | Blocker |
|---|---|---|
| `renew` fallback paths when `opts.renew === undefined` (`relay-source.ts:266-268`, `:286-289`) | `createRelayDeliveries` always passes `renew` (`relay-deliveries.ts:46`) | Tests call `createRelaySource` without `renew` |
| `refreshToken` forwarding to the relay | The relay stores `null` (`relay/src/index.ts:158`) | Older relays; check `relay-login.ts` body |
| The App-key installation broker (`createTokenBroker`, `jwt.ts`) if no machine sets `config.githubApp` | `startGithubAppBroker` returns `null` when unset (`setup.ts:37`) | Unknown whether Macbook or Studio configure it |

## Questions for James

- Does any machine set `config.githubApp` (App private key), or do all machines read with the user token from `relay-login`?
- Should this directory split into `relay-client/` and `github-tokens/`?
