# state: the stores that keep docketship's records, and the one interface (`StateStore`) that puts them in sqlite or memory

Paths: `src/state/`, `src/state/json-file.ts`, `src/state/json-map-store.ts`, `src/state/prefs-store.ts`, `src/state/seen-store.ts`, `src/state/reviewed-store.ts`
Size: 2045 source lines in 17 files (1708 in the 12 files of `src/state/`, 337 in the five root files); tests 12 unit files (9 in `tests/unit/state/`, plus `json-file`, `json-map-store`, `prefs-store`), 2 integration files matched by name (`hub/hub-sqlite-state`, `hub/reviewed-refresh`), 0 contract files. Counts come from `wc -l` and `ls tests/` this session; the picker.db modules (`src/launch/ledger.ts`, `src/producer/runtime/storage.ts`, `packages/hub/src/rows/row-log.ts`) are listed under "Depends on" and not counted here.

## Inputs

| Input | Format | Entry point |
|---|---|---|
| Store URL: `config.stateStore.url`, else `DOCKETSHIP_STATE_URL` | `z.object({ url: z.string().min(1) }).optional()` at `src/config/config.ts:194`; env read through `readEnv(env, 'STATE_URL')` | `packages/hub/src/serve-live.ts:448` |
| Scheme dispatch (`sqlite:<path>`, `memory:`) | string; any other scheme throws `unsupported state store scheme "<scheme>"; use sqlite:<path>` | `src/state/open-state-store.ts:6` |
| `StateStore` calls from every shared-state module (ledger, prefs, start queue, GitHub mirror, thread state, effect claims, story budget, post-merge claim, token samples, activity) | interfaces `KeyValue` (`state-store.ts:31`), `RecordSets` (`:46`), `ChangeLog` (`:58`), `Leases` (`:89`), joined as `StateStore` (`:125`) | `src/state/sqlite-state-store.ts:25`, `src/state/memory-state-store.ts:4` |
| `POST /api/me/prefs` (key in the body), `GET /api/me/prefs`, `GET /api/rows/seen`, `PATCH /api/rows/seen/{login}` | JSON body `{ key, value }`, `{ kind, entries }` | `packages/hub/src/settings-services.ts:96,92`, `packages/hub/src/seen-service.ts:32,44` |
| `prefs.json`, `reviewed.json` | `z.record(z.string(), z.string())` through `JsonMapStore` | `src/state/json-map-store.ts:17` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| sqlite tables `kv`, `records`, `log` in the file a `sqlite:<path>` store URL names | DDL at `src/state/sqlite-state-store.ts:9-11` | `src/state/sqlite-state-store.ts:25`, opened through `openStateStore` at `packages/hub/src/serve-live.ts:461` |
| JSON files via temp file, fsync and rename | `writeJson(path, value, { mode? })` | `src/state/json-file.ts:12` |
| Corrupt JSON set aside as `<path>.corrupt-<epoch ms>` | `readJsonOrQuarantine` | `src/state/json-file.ts:39` |
| `GET /api/me/prefs`, `GET /api/rows/seen` responses | `Record<string, string>`, `SeenSnapshot` | `packages/hub/src/settings-services.ts:92`, `packages/hub/src/seen-service.ts:32` |
| Store health (`up`/`down`) on the page banner | `StoreHealth` from `probeStore` (`src/state/store-health.ts:63`) | `storeProbeOf` `src/state/store-health.ts:92` |

## Formats

| Type | Defined at | Runtime schema on read |
|---|---|---|
| `StateStore` and its four interfaces | `src/ports/state-store.ts:31-132` | None. Values come back as `unknown`; each caller validates (or does not). |
| `prefs` set record `{ value }` | `PrefRecordSchema` at `packages/hub/src/settings-services.ts:28` | zod |
| `prefs` change entry `{ key }` | `PREFS_LOG` (`src/state/shared-prefs.ts:4`); no source parses an entry | none |
| `seen` record `{ value, at }` and id tuple | `SeenRecordSchema`, `IdSchema` at `src/state/seen-store.ts:11-12` | zod, skips bad rows |
| Followed-record change `{ put, del }` | `src/state/followed-records.ts:9` | zod |
| `FencedClaim` | `src/ports/state-store.ts:80`; written by `claimFenced` and `writeFenced` in `src/state/sqlite-state-store.ts:115-129` | `fencedClaim` (`src/state/sqlite-state-store.ts:79`) checks `claim.epoch === epoch` on read |
| Prefs file (flat string map) | `JsonMapStore<string>` at `src/state/json-map-store.ts:9` | zod `z.record(z.string(), z.string())`; values stay opaque strings (JSON inside a string for `repos:disabled`, `settings:*`) |
| `repos:disabled` and `autostart:repos` values | `RepoListSchema` at `src/state/prefs-store.ts:6` | zod inside `try`; a malformed value reads as an empty list (`:16`, `:38`) |
| Reviewed file `{ <prRowId>: <headSha> }` | `src/state/reviewed-store.ts:13` | zod string map |
| `Prefs` interface | `src/state/prefs-store.ts:22` | n/a |

Types defined twice: `ChangeSchema` is declared separately in `shared-start-queue.ts:19`, `followed-records.ts:9` and `shared-ledger.ts:57`, each with its own shape. The `<set>:changes` log convention is implemented in `followed-records.ts` and again in `shared-start-queue.ts` and `shared-ledger.ts`, each with its own `safeParse` loop.

## Depends on, used by

- Imports from: `src/ports` (the sqlite handle through `ports().state.openDb`, `src/state/sqlite-state-store.ts:27`), `src/page/seen-model.ts` (from `src/state/seen-store.ts:2`), `src/util/`, `zod`.
- Imported by: 39 files under `src/` and 42 under `packages/` (`rg -l` for `state/`, `prefs-store`, `json-file`, `json-map-store`, `seen-store`, `reviewed-store`). The main consumers are `packages/hub/src/serve-live.ts`, `packages/hub/src/serve.ts`, `packages/hub/src/row-writes.ts`, `packages/hub/src/ledger-sync.ts`, `src/launch/shared-ledger.ts`, `src/launch/shared-start-queue.ts`, `src/github-mirror/state-store-mirror.ts`, `src/budget/story-budget.ts`, `src/github-writes/post-merge.ts`, `src/tokens/sampler.ts`, `src/activity/sample.ts`.
- The `picker.db` modules are outside `src/state/` and are not behind `StateStore`: `src/producer/runtime/storage.ts` (schema, snapshot table), `src/launch/ledger.ts` (launch, automation, sent_model, snooze), `packages/hub/src/rows/row-log.ts`, `packages/agent/src/source/ledger.ts`.

## Documented

| Doc | Matches the code? |
|---|---|
| `reqts/state-table.md` | Mostly. Lines 84-86 list `kv`, `records` and `log` with kind "picker.db table", but the `sqlite:` store URL names their file (`openStateStore`, `src/state/open-state-store.ts:8`), and nothing opens a `state.db` or `picker.db` for them. A test (`tests/unit/state/state-table.test.ts`) holds the table to the code. |
| `reqts/shared-state-consolidation.md` | Section 3 states that `picker.db` tables move into the store. The hub keeps `seen` in the store (`packages/hub/src/row-writes.ts:103`), and the shared ledger keeps `launch`, `snooze`, `automation` and `adopted` there (`src/launch/shared-ledger.ts:73`); the other tables were not re-checked this session. |
| `reqts/state-and-queue-architecture.md` | Not line-checked this session. |
| `docs/analysis/2026-10-26-data-architecture-review.md`, `docs/analysis/2026-10-29-v1-architecture-review.md` | Not line-checked this session. |

## Clarity

Grade 3 of 5. The `StateStore` interfaces are small and named well. The grade drops for these reasons.

- Three persistence mechanisms coexist for one fact. Prefs live in `prefs.json` (`src/state/prefs-store.ts:56`) or in the record set `prefs` (`PREFS_SET`, `src/state/shared-prefs.ts:3`); the hub picks when it opens its stores (`packages/hub/src/serve-live.ts`). The same split repeats for the start queue, thread records, model select (`src/model-select/store.ts:2`) and thread limits (`src/limits/store.ts:48`).
- The store choice is spread over the hub: `packages/hub/src/serve-live.ts:461` opens the URL, and `packages/hub/src/app.ts:371,590` and `packages/hub/src/sandbox.ts:278,290` fall back to `createMemoryStateStore()`. A reader cannot tell from one place which records survive a restart.
- Memory fallback loses data silently. With no `options.stateStore`, `packages/hub/src/app.ts:371` (page sessions and API tokens) and `:590` (the GitHub reader) use `createMemoryStateStore()`, so a restart empties them.
- Stringly-typed values. `Prefs` is `Record<string, string>` (`src/state/prefs-store.ts:23`); structured settings ride inside it as JSON strings (`src/model-select/store.ts:2`, `src/limits/store.ts:48`).
- `src/state/shared-prefs.ts` (234 lines) mixes the follower loop, the prefs seed from a file, the pref-change diff and the repo-toggle logic.

## Tests

Boundary tests: `tests/integration/hub/hub-sqlite-state.test.ts` boots the hub on a `sqlite:` store, and `tests/integration/hub/reviewed-refresh.test.ts` runs the hub over a shared `reviewed` set. `tests/unit/state/state-store.test.ts` runs the shared contract over the memory and sqlite backends. `tests/unit/state/state-table.test.ts` parses `src` and the table, which makes it a guard test.

Internals tests (prune candidates, not verified for call-count assertions this session): `tests/unit/json-map-store.test.ts` and `tests/unit/json-file.test.ts` test private helpers that the integration prefs tests already reach. Mark each as a candidate only after reading it.

## Lean-down

| Candidate | Search that bears on it |
|---|---|
| `snooze_import` table (`src/producer/runtime/storage.ts:76`) | `reqts/state-table.md:80` states "No importer remains". `rg "snooze_import" src` matches only `storage.ts:76`. |
| `seen` table in `picker.db` (`src/producer/runtime/storage.ts:113`) | Retired per `reqts/state-table.md:83`. `rg "importSeenFromDb\|FROM seen" src packages` finds no reader, so the table definition can go. |
| `PrefsStore` file mode when a shared store exists | Open: the bridge-side seeding code (`createSharedPrefs`) moved to `tests/helpers/shared-prefs.ts`; no `src` file seeds the store from `prefs.json`. |
| `memory:` scheme in `openStateStore` (`open-state-store.ts:11`) | Callers: `rg "openStateStore\('memory"` was not run this session. |

## Questions for James

- Should the hub's state store file (`--state-url`, `packages/hub/src/serve-live.ts:448`) and `hub.sqlite` (`packages/hub/src/serve-live.ts:534`) become one file?
- Should `picker.db` tables `launch`, `automation`, `snooze` move wholly into the store, with `picker.db` reduced to caches and `row_log`?
