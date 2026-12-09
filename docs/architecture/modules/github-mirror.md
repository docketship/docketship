# github-mirror: a transport-neutral store of each tracked repo's issues, open PRs and meta, updated by applying webhook patches without a GitHub read

Paths: `src/github-mirror/`, `src/github-mirror/adapters/`
Size: 1,499 source lines in 14 files (984 in the core, 515 in `adapters/`); tests 10 unit files (`tests/unit/github-mirror/`), 0 integration files, 0 contract files.

## Inputs

| Input | Format | Entry point |
|---|---|---|
| `mirror.ingest(event)` from a transport | `WebhookEvent { id, repo, event, action?, payload }`, `src/github-mirror/types.ts:82`; `payload` is the patch from `webhookState` | `src/github-mirror/router.ts:77` |
| Webhook payload plus event name | Unknown JSON | `webhookState`, `src/github-mirror/webhook.ts:13` |
| Store reads and writes | `MirrorStore`, `src/github-mirror/store.ts:5` | Implemented by `createStateStoreMirrorStore` `state-store-mirror.ts:45` (any `StateStore`: sqlite or memory) and `memory-store.ts:12` |
| Backfill source | `MirrorBackfillSource { issues(repo), prs(repo) }`, `src/github-mirror/backfill.ts:8` | `src/github-mirror/backfill.ts:34` |
| Picker graphs and work | `Graph`, `RepoWorkHeld` | `src/github-mirror/adapters/picker.ts:377` (`mirrorStateFromGraph`), `:392` (`mirrorStateFromWork`) |
| `gh api graphql` and REST through the `gh` port | via `fetchGraphAsync`, `fetchRepoWork` | `src/github-mirror/adapters/gh-backfill.ts:20` |
| CLI `docketship mirror sync <owner/repo> [--force]` | argv | `runMirrorSync` `src/cli/commands/mirror-sync-cli.ts:29` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| `IngestResult { applied, needsBackfill, change }` | `src/github-mirror/types.ts:91` | `src/github-mirror/router.ts:65`, `:73`, `:92`, `:108` |
| `MirrorChange` to subscribers and to the change log | `{ repo, kind: 'issues' | 'prs' | 'meta', numbers, removed }`, `types.ts:70` | `router.ts:70-71` (`appendChange`, listeners) |
| Reads: `issues`, `issue`, `prs`, `meta`, `readAfter` | `MirrorIssue[]`, `MirrorPr[]`, `MirrorMeta` | `router.ts:102-111` |
| State store keys `gh:changes`, `gh:repos`, `gh:<repo>:issues`, `gh:<repo>:prs`, `gh:<repo>:mirror-meta` | Hash fields per number; JSON values | `src/github-mirror/state-store-mirror.ts:46-50` |
| Backfill call to `backfill(repo)` | `Promise<unknown>` | `router.ts:40-43` |
| Picker-shaped records | `Graph`, `RepoWorkHeld`, `GraphIssue`, `OpenPr` | `src/github-mirror/adapters/picker.ts:98`, `:167`, `:277`, `:339` |

## Formats

| Type | Defined | Runtime schema at the boundary |
|---|---|---|
| `MirrorIssue`, `MirrorPr`, `MirrorMeta`, `MirrorChange`, `WebhookEvent`, `IngestResult` | `src/github-mirror/types.ts` | Reducers parse the inbound patch with zod (`reduce.ts:6-20`, `reduce-pr.ts`, `reduce-edge.ts`). Stored fields that are not mirror records are skipped with a `warn` line (`state-store-mirror.ts:62`) |
| Webhook patch | Free-form `Record<string, unknown>`, `webhook.ts:4` | Checked only by the reducers; `webhookState` checks that keys are objects |
| `GithubMirror` | `src/github-mirror/router.ts:10` the second `GithubMirror` at `src/sync/github-mirror.ts:235` (deleted in #2368) | One definition now |
| `MirrorChange` | `types.ts:70`; `ChangeEntrySchema` in `src/sync/github-mirror.ts:50` (deleted in #2368) | `ChangeEntrySchema` no longer exists in `src` |
| `ext` bags on issue, PR and meta | `Record<string, unknown>`, `types.ts:30`, `:46`, `:66` | None; the picker adapter owns the keys |

## Depends on, used by

- Imports from: `src/state/state-store.ts` (store adapter), `zod`, `src/util/errors.ts`; the `adapters/` files also import `src/producer/*` (picker types, GitHub fetchers).
- Imported by (from `/usr/bin/grep -rlE "github-mirror/[a-z/-]+\.(js|ts)'" src packages/*/src relay/src`): `src/cli/commands/mirror-sync-cli.ts`, `relay/src/index.ts`, and in `packages/hub/src`: `github.ts`, `sandbox.ts`, `serve-live.ts`, `parked.ts`, `hub-mirror-store.ts`, `hub-records.ts`, `mirror-snapshot.ts`, `closed-with-open-pr.ts`, `issue-stale.ts`, `automation-github.ts`.

## Documented

| File | Matches the code? |
|---|---|
| `reqts/github-mirror-component.md` | Partly. Line 11 lists "a direct webhook" as a transport; `/usr/bin/grep -rnE "x-github-event|X-Hub-Signature" src` returns no match, so only deliveries forwarded by the relay reach `ingest`, through the hub (`packages/hub/src/github.ts:655`). Lines 26 and 48 show `backfill` passed to the router; `createGithubMirror({ store, log })` is called with no backfill argument at `packages/hub/src/github.ts:423` |
| Comment `src/github-mirror/webhook.ts:2` ("the direct webhook sources") | Drifted; no direct webhook source exists |
| Comment `src/github-mirror/index.ts` (deleted in chore/docketship-audit-cleanup) | The file was 10 lines: two exports and six blank lines. No source file imported it, so the barrel is gone |

## Clarity

Grade 4 for the core, 3 for `adapters/`.

- Hits: the core names are plain (`reduce-pr.ts`, `router.ts`, `store.ts`) and the types file has no picker imports (`types.ts:1-2`).
- Hits: `adapters/picker.ts` is 377 lines. It maps types, merges meta and keeps comment ids in one file.
- Hits: one apply path exists for one event: the router reduces into the store (`router.ts:76`). The reader's in-memory apply path went with `createGithubReader` (#2917), and `applyIssueListEvent` and `applyPrListEvent` went with it (#2962).
- Hits: `bootstrapIfEmpty` and `backfill` in the router do nothing in production, because `createGithubMirror` (`packages/hub/src/github.ts:423`) gets no backfill (the hub builds its own `createBackfiller` at `:431`).
- Hits: `webhookState` has a `repository` case (`webhook.ts:36`) that no reducer reads (`router.ts:31-32` list issue and PR events only).
- Hits: stringly state: `event: string`, `payload: unknown` on `WebhookEvent` (`types.ts:84-87`).

## Tests

- Boundary: `router.test.ts` (9 cases) calls `ingest` against `createMemoryMirrorStore` and reads `issues` and `prs` back. `contract.test.ts` (2 cases) runs one store contract against both stores.
- Pure functions: `reduce.test.ts`, `reduce-pr.test.ts`, `reduce-edge.test.ts` (41 cases) call reducers directly. They are the right level for pure functions.
- Internals: no `toHaveBeenCalled` or spies in this directory (`/usr/bin/grep -cE "toHaveBeenCalled|vi.spyOn"` returned 0 for all 10 files).
- Prune candidates: `backfill.test.ts` and `gh-backfill.test.ts` (8 cases) cover the router's `backfill` path, which the hub never runs (`createBackfiller` has two callers, `src/cli/commands/mirror-sync-cli.ts:42` and `packages/hub/src/github.ts:431`, and neither passes it to the router). Keep them while `mirror-sync` stays.

## Lean-down

| Candidate | Evidence | Blocker |
|---|---|---|
| Router `backfill` option, `bootstrapIfEmpty`, `needsBackfill` (`router.ts:28-74`) | `createGithubMirror` has one call site (`packages/hub/src/github.ts:423`) and passes no `backfill` | `mirror-sync-cli.ts` uses `createBackfiller` on its own, and the reducers still return `needsBackfill` that `gh-reader/ingest.ts` read (deleted in #2917) |
| `webhookState` `repository` case (`webhook.ts:36-40`) | No reducer for `repository` in `router.ts` | `src/registry-rename.ts` (deleted in #3047) read the raw delivery for a rename; check before removal |
| `createMemoryMirrorStore` outside tests | Moved to `tests/helpers/memory-mirror-store.ts`; no `src` file calls it | A test fake |

## Questions for James

- Does a second consumer of the mirror exist or come soon? If not, the "transport-neutral" split costs two type sets (`MirrorIssue` and `GraphIssue`) and one 389-line adapter.
