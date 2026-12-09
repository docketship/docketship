# GitHub data flow: how a webhook reaches a picker row, and every place docketship reads GitHub

The running hub (default port 8977, `packages/hub/src/cli.ts:122`) is not the entry point for webhooks. GitHub posts to the relay Worker, and the hub opens a WebSocket to the relay and receives frames. `/usr/bin/grep -rnEi "x-github-event|x-hub-signature" src packages --include='*.ts'` returns no match, so no hub route accepts a GitHub delivery. The hub is also not the only reader of GitHub: on 2026-11-03, 158 `gh` call lines in 46 files outside the reader and mirror path read or write GitHub directly (table b).

## (a) Webhook path, GitHub to picker row

```mermaid
sequenceDiagram
    participant GH as GitHub
    participant W as Relay Worker
    participant DO as Relay Durable Object
    participant B as Hub relay client (relay-source)
    participant R as Hub GitHub (applyDelivery)
    participant M as Mirror and state store
    participant P as Picker rows
    GH->>W: POST /github/webhook (relay/src/index.ts:326)
    W->>W: verifySignature (relay/src/index.ts:328, relay/src/signature.ts:6)
    W->>DO: fetch on getByName('app') (relay/src/index.ts:331)
    DO->>DO: webhookState and append to SQLite (relay/src/index.ts:116, :130, :251)
    DO-->>B: delivery frame over WebSocket (relay/src/index.ts:131, :276, relay/src/frame.ts:28)
    B->>B: FrameSchema parse, sink.delivery (src/github-app/relay-source.ts:156, :178)
    B->>R: github.applyDelivery (packages/hub/src/serve.ts:1067)
    R->>R: queue per repo, FrameSchema parse, drop an unlisted repo (packages/hub/src/github.ts:578-598, :774-787)
    R->>M: mirror.ingest (packages/hub/src/github.ts:633, src/github-mirror/router.ts:50)
    M->>M: reduce, save, appendChange (src/github-mirror/router.ts:44)
    M->>P: onMirrorChange wakes the live feed (packages/hub/src/github.ts:315, packages/hub/src/serve.ts:385)
    P-->>P: hub GET /api/rows and socket events (src/page/hub-reads.ts)
```

| Hop | Step | file:line |
|---|---|---|
| 1 | GitHub posts the event; the Worker reads the raw body | `relay/src/index.ts:326-327` |
| 2 | HMAC-SHA256 check against `X-Hub-Signature-256`; 401 on failure, the object is not woken | `relay/src/index.ts:328-330`, `relay/src/signature.ts:6` |
| 3 | The Worker forwards the verified body to the single Durable Object `app` | `relay/src/index.ts:331` |
| 4 | The object parses the body; `installation` events close every socket with 4000 | `relay/src/index.ts:104-111` |
| 5 | `webhookState` builds the patch; the object logs one row per delivery id in SQLite | `relay/src/index.ts:116`, `:130`, `:251`; `src/github-mirror/webhook.ts:13` |
| 6 | `fanOut` sends one frame to each socket whose repo list holds the repo | `relay/src/index.ts:267-280` |
| 7 | The hub's relay client parses the frame with zod and calls `sink.delivery`; the id becomes the next `?after=`. The hub keeps the socket open only while it holds the `relay:owner` lease (30 s TTL, renewed by a 10 s poll) | `src/github-app/relay-source.ts:142-178`, `packages/hub/src/hub-relay.ts:85-91`, `packages/core/src/relay-owner.ts:5-11` |
| 8 | `hub serve` hands each delivery to `github.applyDelivery`; a failure logs `relay delivery <id> failed` | `packages/hub/src/serve.ts:1067-1066` |
| 9 | `applyDelivery` queues the frame behind the repo's earlier deliveries, parses it with `FrameSchema`, and changes nothing for an unparsable frame or a repo the hub does not list | `packages/hub/src/github.ts:577-597`, `:773-786` |
| 10 | With a state patch: the hub moves marker refs, then calls `mirror.ingest`. Without one: a `sub_issues` or `issue_dependencies` event reads the repo whole, and any other event is dropped | `packages/hub/src/github.ts:598-632` |
| 11 | The reducer writes issues or PRs and one change entry | `src/github-mirror/router.ts:44`, `:50-74` |
| 12 | A patch the mirror cannot settle (`needsBackfill`): an edge event reads the named issue alone; any other event queues a repo read that starts at the newest `updatedAt` the mirror held, after the repo's queue moves on. An applied `issues` or `issue_comment` delivery for an open issue the held copy predates also reads that issue alone, because the payload lists no blockers (#2983). A `check_run` or `check_suite` that finished without failing (or was cancelled) on a PR the mirror holds as not `success` reads that PR alone, outside the repo read cooldown, because one run cannot prove the head's other runs passed (#4552) | `packages/hub/src/github.ts:667-695` |
| 13 | After the mirror applies a merged PR, an opened PR, a completed check suite or a closed issue, the hub calls `onMerged`, `onPrOpened`, `onCheckSuiteCompleted` or `onIssueClosed` without awaiting it | `packages/hub/src/github.ts:633-664` |
| 14 | Each change-log entry the hub appends calls `onMirrorChange`, which wakes the live feed; the feed's next pass re-derives rows | `packages/hub/src/github.ts:315`, `packages/hub/src/serve.ts:246`, `:381` |
| 15 | The page reads rows from the hub: `GET /api/rows` over REST, then `api/rows` socket events (#2113; the old `GET /api/rows` and `/api/rows/stream` routes of the deleted bridge are gone) | `src/page/hub-reads.ts` |
| 16 | Independent of webhooks, the hub backfills each listed repo whose last read is older than 15 minutes, one repo at a time | `packages/hub/src/serve.ts:212`, `:1051-1095` |

Gaps on this path:

- Hop 10 drops a delivery that has no state patch and whose event is not an edge event. `github.ts:600` returns `none` for it, and the change reaches the mirror at the next periodic backfill (hop 16). The log line at `:603` (`carries no state patch`) fires for edge events only.
- Hop 10 needs a state store. `hub serve` exits 2 with `no state store` when none of `--state-url`, `stateStore.url` and the variable named by `STATE_URL_ENV` (`src/ports/state-store.ts:7`, value `DOCKETSHIP_STATE_URL`) is set (`packages/hub/src/serve-live.ts:448-452`).
- Hop 12 reads on the App installation token where one covers the repo, and on the hub machine's `gh` login for any other repo or when the hub has no usable App key (docketship#5156, `readerGh` in `packages/hub/src/github.ts`). A signed-out `gh` login fails each such repo with `GH_SIGNED_OUT`, and the backfill pass logs one line naming `gh auth login`.
- The relay is a second consumer of GitHub's REST API (check-a-token, user installations): `relay/src/github.ts:32`, `:71`. Those calls never reach the hub or the mirror.

## (b) Every place docketship reads GitHub

Counts come from commands run on 2026-11-03, before #2368 deleted `src/shell/`, `src/server/` and `src/sync/` (deleted in #2368):

| Pattern | Result |
|---|---|
| `'gh'` or `"gh"` literal in `src relay hooks commands scripts` | 2 files, 1 hit each: `src/adapters/node.ts:25` (the only spawn) and `src/github-mirror/state-store-mirror.ts:45` (key prefix `gh`) |
| `api.github.com` | `relay/src/github.ts` 2, `src/github-app/token-broker.ts` 1, `src/adapters/github-app-register.ts` 1 |
| `graphql` | 12 files: `src/producer/issue-graph/fetch.ts` 6, `src/producer/pr-graph/fetch.ts` 4, `packages/hub/src/github-read/gh-reader/load.ts` (deleted in #2917) 2, `src/shell/gh-cost.ts` (deleted in #2368) 2, `src/hooks/goal-stop-cap.ts` 2, and one each in `issue-graph/schema.ts`, `shell/github-reads.ts`, `shell/rate-budget.ts`, `shell/pr-state.ts`, `server/options.ts`, `sandbox/bridge.ts`, `merge-pr.ts` |
| Port call lines (`ghPort`, `gh.run(`, `gh.runSync(`, `io.gh.`, `ctx.gh.run`, `deps.gh.run`, `ports().github.run`) | 182 lines in 51 files under `src` |
| Of those, in the reader and mirror path (`shell/gh-reader`, `github-reader`, `github-reads`, `gh-app-reads`, `producer/*/fetch`, `github-mirror/`, `sync/`) | 24 lines in 6 files |
| Of those, outside that path | 158 lines in 46 files; about 58 match read arguments (`view`, `list`, `--json`, `--jq`, `api <path>`) and about 43 match write arguments (`-X`, `comment`, `close`, `merge`, `-f state`); the rest build argv in helpers. A line-level pattern, not a call-graph count |
| `hooks/`, `commands/`, `scripts/` spawns of `gh` | 0 in `hooks/` and `commands/` code; `scripts/test-durations.ts:7` and `commands/next.md:14` name `gh` in text only (deleted in chore/docketship-audit-cleanup) |

Top bypass files (lines): `src/producer/picker/issue-marker-write.ts` 11, `src/done-check/done-check.ts` 11, `src/cli/commands/story-related-cli.ts` 7, `src/onboard/github.ts` 7, `src/github-writes/merge-pr.ts` 6, `src/cli/commands/issue-status-cli.ts` 6, `src/cli/commands/verify-daily-cli.ts` 5, `src/server/wire-automation.ts` 5 (deleted in #2368), `src/producer/picker/review-actions.ts` 5, `src/migrate-overrides.ts` 5 (deleted in #2013), `src/ladder-migrate.ts` 5 (deleted in #2013).

| # | Read site | file:line | Transport | Through mirror or sync? |
|---|---|---|---|---|
| 1 | Only `gh` spawn: `nodeGitHub().run` and `.runSync` | `src/adapters/node.ts:25` | `gh` CLI child process | All `gh` reads funnel here |
| 2 | Relay delivery stream | `src/github-app/relay-source.ts:75`, `:341` | WebSocket from relay | Yes: hops 9 to 11 above, into the mirror |
| 3 | Issue graph read (whole repo) | `src/producer/issue-graph/fetch.ts:278`, `:416-434` | `gh api graphql` | Reader path; result saved to the mirror (`packages/hub/src/github-read/gh-reader/load.ts:23` (deleted in #2917); no production caller since #2368) |
| 4 | Issue list probe with ETag | `packages/hub/src/github-read/github-reads.ts:42` | `gh api -i` with `If-None-Match` (REST) | Reader path; the ETag lives in mirror meta |
| 5 | PR work read | `src/producer/pr-graph/fetch.ts:445` (`readGraphql`), `:222` (`readContexts`), `:287` (`readFiles`) | `gh api graphql` | Reader path; held in PR work |
| 6 | Open PR heads and required checks | `packages/hub/src/github-read/github-reads.ts:90`, `:102` | `gh api` REST and graphql | Reader path; held in PR work |
| 7 | PR state and checks | `packages/hub/src/github-read/pr-state.ts:8`, `:52` | `gh pr view`, `gh api graphql` | Bypass: direct read at the call |
| 8 | Poll timers: repo sweep every 15 min, PR poll, 10 s repo gap | `packages/hub/src/github-read/gh-reader/state.ts:12`, `:18`, `:25` (deleted in #2917) | Timers that mark keys dirty, then sites 3 to 6 | Reader path |
| 9 | Startup and periodic backfill of every listed repo | `packages/hub/src/serve.ts:1101-1121`, `:1137` | `refreshRepo`, then the backfiller (sites 3 and 5) | Writes into the mirror |
| 10 | Relay delivery applied to the mirror | `packages/hub/src/github.ts:577-632` | `mirror.ingest` on the delivery's state patch | This is the mirror layer |
| 11 | Read after a write (`readBack`) | `packages/hub/src/github.ts:748-761` | One issue or PR read on the App token | Writes into the mirror |
| 12 | Repo override file, and the repo's feature map directory (#4794) | `packages/hub/src/github.ts:485`, `:1005` (`readRepoFile`); `packages/hub/src/github-read/feature-map.ts` | `gh api` on the App token, or on the `gh` login where no installation covers the repo | Stored beside the mirror as `gh:<repo>:meta`, fields `file` and `features` |
| 13 | Backfill CLI | `src/github-mirror/adapters/gh-backfill.ts:20`, `src/cli/commands/mirror-sync-cli.ts:42` | Sites 3 and 5 | Writes into the mirror (issues and PRs to `hub.sqlite`) |
| 14 | Merge and review actions at click time | `src/github-writes/merge-pr.ts:49-52`, `src/producer/picker/review-actions.ts` | `gh pr view`, `gh api` | Bypass |
| 15 | Done-check status | `src/done-check/done-check.ts:387`, `:405`, `:420` | `gh pr view`, `gh api` via `ghRead` | Bypass |
| 16 | Marker writes and sync | `src/producer/picker/issue-marker-write.ts`, `src/github-writes/marker-sync.ts`, `src/github-writes/label-sync.ts`, `src/github-writes/epic-id-sync.ts` | `gh api`, `gh issue` | Bypass (writes, with some reads) |
| 17 | Shared-check issues | `packages/hub/src/github-read/shared-checks.ts:59` | `gh api --paginate` | Bypass |
| 18 | Story and epic CLIs | `src/cli/commands/story-related-cli.ts:44-110`, `src/cli/commands/issue-status-cli.ts:142`, `src/cli/commands/verify-daily-cli.ts`, `src/cli/commands/epic-verify-cli.ts` | `gh api`, `gh issue`, `gh pr` via `runSync` | Bypass |
| 19 | Audit | `src/audit/github-source.ts:36-131`, `src/cli/commands/audit-cli.ts`, `src/cli/commands/audit-daily-cli.ts` | `gh pr list`, `gh issue list` | Bypass |
| 20 | Onboarding | `src/onboard/github.ts:17-100`, `src/onboard/context.ts` | `gh api user`, `search/issues`, `repos/...` | Bypass |
| 21 | Stop hook | `src/hooks/goal-stop-cap.ts:187`, `:230`, `:238` | `gh api graphql` via `runSync` | Bypass; runs in the hook process, not the hub |
| 22 | Post-merge, worktree cleanup, fix-thread, doctor | `src/github-writes/post-merge.ts`, `src/cli/commands/worktree-cleanup-cli.ts`, `src/launch/fix-thread.ts`, `src/cli/commands/doctor-cli.ts` | `gh` | Bypass |
| 23 | App installation tokens | `src/github-app/token-broker.ts:110`, `:121` | `fetch` to `api.github.com` (`/app/installations`, `access_tokens`) | Not a data read; sets `GH_TOKEN` for sites 3 to 6 (`gh-env.ts:7`) |
| 24 | User token lists and refresh | `src/github-app/token-broker.ts:225`, `:318-322` | `fetch` to `api.github.com` and `github.com/login/oauth` | Not a data read |
| 25 | Device flow login | `src/github-app/relay-login.ts:15-16` | `fetch` to `github.com/login` | Not a data read |
| 26 | App registration | `src/adapters/github-app-register.ts:167` | `fetch` to `api.github.com/app-manifests` | Not a data read |
| 27 | Relay's own GitHub calls | `relay/src/github.ts:32`, `:71` | `fetch` from the Worker | Outside the hub |
| 28 | Relay probe of session | `src/github-app/relay-source.ts:269` | `fetch` to the relay `GET /bridge` | Reads the relay, not GitHub |

## Reading the table

- Reads in rows 3 to 12 are the path the mirror covers. Rows 7 and 14 to 22 call `gh` directly; their result lands in no store, and the picker's next reader pass does not see it until a webhook or poll arrives.
- Webhooks have one ingress, the relay `POST /github/webhook`. GitHub data has two ingresses into the hub: the relay stream (site 2) and `gh` (site 1).
