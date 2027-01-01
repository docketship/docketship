# Client API usage: every HTTP call the page and the wall frame make to the hub

Scope: `src/page/` (78 TypeScript files, 10,891 lines) and `src/frame/` (12 TypeScript files, 1,607 lines). The table was first written against `docs/architecture/openapi/bridge.yaml` (deleted in #2368); the hub's spec is `packages/hub/openapi.yaml`. Evidence commands: `rg -n "browserFetch|call\(|EventSource" src/page`, `rg -n "fetchJson|ports\(\)\.env\.fetch" src/frame`, and a `yq` listing of the spec's paths compared with the table below. A route the table names that `packages/hub/openapi.yaml` does not list is a `call()` fallback for a page shell that names no hub (`pageHubConfig() === null`, `src/page/api.ts:31`).

## Summary

| Measure | Count |
|---|---|
| Page call sites (table rows; the row stream appears twice, once per cast event) | 54 |
| Page distinct method plus path pairs | 48 |
| Frame call sites to the hub | 7 |
| Frame call sites to the frame's own server | 1 (`GET /frame.json`) |
| Distinct method plus path pairs across both clients | 53 |
| Page responses cast with `as` | 32 |
| Page responses narrowed by a hand-written guard | 5 (action route, host-appearance, t3-theme, row lifecycle, lifecycle summary) |
| Page calls that read no response body | 16 |
| Page text body | 1 (row log) |
| Frame responses narrowed by a hand-written guard | 5 of 5 that read a body |
| Calls validated by a schema library (zod or similar) | 0 (`rg "from 'zod'" src/page src/frame` finds nothing) |
| Client paths missing from `bridge.yaml` (deleted in #2368) | 0; `GET /frame.json` and `POST /autostart` belong to the frame server |

The three `call()` helpers at `src/page/api.ts:16`, `src/page/settings-api.ts:8` and `src/page/views-api.ts:27` are copies: each builds the JSON request through `fetchThroughRestart`, throws `new Error(message)` on a non-2xx answer, and returns the `Response`. `GET /api/me/prefs`, `PUT /api/me/prefs/{key}` and `GET /api/me/viewer` each have two call sites in different files (`api.ts:150-151` and `settings-api.ts:33-34`; `settings-api.ts:35` and `views-api.ts:47`).

## Calls

| Client | Method | Path | Calling file:line | Response type the client assumes | Runtime check |
|---|---|---|---|---|---|
| page | GET | hub `/api/rows/{id}/log?format=text` | `src/page/hub-reads.ts` | string (text body) | none (text body) |
| page | socket | hub `api/rows` events, first state by `GET /api/rows` and `/api/system/health` | `src/page/hub-reads.ts` | PageRowsPayload | `as` cast |
| page | GET | hub `/api/build` | `src/page/build-poll.ts:14` | `{ build }` | typeof guard |
| page | GET | hub `/api/rows` | `src/page/hub-reads.ts` | PageRowsPayload | `as` cast |
| page | GET | `/api/system/updater` | `src/page/api.ts:80` | { problem: string or null } | `as` cast |
| page | POST | hub `/api/rows/{id}:{verb}` | `src/page/hub-writes.ts:101-130` (called from `src/page/api.ts:82`) | ActResponse (result: unknown; status and error text read by hand) | hand-written guard |
| page | POST | `/api/theme-setup` | `src/page/api.ts:84` | ThreadResult | `as` cast |
| page | GET | `/api/theme-setup` | `src/page/api.ts:85` | { reportedAt: string or null } | `as` cast |
| page | POST | `/api/errors/fix` | `src/page/api.ts:88` | ThreadResult | `as` cast |
| page | POST | `/api/refresh` | `src/page/api.ts:89` | none | body not read |
| page | GET | `/api/limits/providers?project=` | `src/page/api.ts:90` | ProvidersPayload | `as` cast |
| page | GET | `/api/me/prefs` | `src/page/api.ts:91` | Record<string, string> | `as` cast |
| page | PUT | `/api/me/prefs/{key}` | `src/page/api.ts:95` | none | body not read |
| page | GET | hub `/api/rows/seen` | `src/page/hub-writes.ts:71` (called from `src/page/api.ts:97`) | SeenSnapshot | `as` cast |
| page | PATCH | hub `/api/rows/seen/{login}` | `src/page/hub-writes.ts:138` (called from `src/page/api.ts:98`) | none | body not read |
| page | GET | `/api/repos/projects` | `src/page/settings-api.ts:24` | { projects: ProjectSummary[] } | `as` cast |
| page | GET | `/api/templates?project=` | `src/page/settings-api.ts:25` | ReturnType<SettingsApi['templates']> | `as` cast |
| page | GET | hub `/api/rows?project=` | `src/page/settings-api.ts` | PageRowsPayload | `as` cast |
| page | PUT | `/api/templates/{action}` | `src/page/settings-api.ts:31` | none | body not read |
| page | DELETE | `/api/templates/{action}` | `src/page/settings-api.ts:32` | none | body not read |
| page | GET | `/api/me/prefs` | `src/page/settings-api.ts:33` | Record<string, string> | `as` cast |
| page | PUT | `/api/me/prefs/{key}` | `src/page/settings-api.ts:34` | none | body not read |
| page | GET | `/api/me/viewer` | `src/page/settings-api.ts:35` | ReturnType<SettingsApi['viewer']> | `as` cast |
| page | GET | `/api/tailnet-access` | `src/page/settings-api.ts:36` | TailnetAccess | `as` cast |
| page | GET | `/api/limits/model-select` | `src/page/settings-api.ts:37` | ReturnType<SettingsApi['modelSelect']> | `as` cast |
| page | PUT | `/api/limits/model-select` | `src/page/settings-api.ts:38` | { warnings: string[] } | `as` cast |
| page | DELETE | `/api/limits/model-select` | `src/page/settings-api.ts:39` | none | body not read |
| page | GET | `/api/limits` | `src/page/settings-api.ts:40` | ReturnType<SettingsApi['limits']> | `as` cast |
| page | PUT | `/api/limits` | `src/page/settings-api.ts:41` | ReturnType<SettingsApi['saveLimits']> | `as` cast |
| page | DELETE | `/api/limits` | `src/page/settings-api.ts:42` | none | body not read |
| page | GET | `/api/repos` | `src/page/settings-api.ts:43` | ReturnType<SettingsApi['repos']> | `as` cast |
| page | PUT | `/api/repos/{owner}/{name}` | `src/page/settings-api.ts:44` | ReturnType<SettingsApi['setRepoEnabled']> | `as` cast |
| page | GET | `/api/repos/autostart` | `src/page/settings-api.ts:45` | ReturnType<SettingsApi['autostartRepos']> | `as` cast |
| page | PUT | `/api/repos/autostart` | `src/page/settings-api.ts:47` | none (then GET at :48) | body not read |
| page | GET | `/api/order/{repo}` | `src/page/priority-api.ts:28` | OrderView | `as` cast |
| page | PUT | `/api/order/{repo}` | `src/page/priority-api.ts:31` | OrderView | `as` cast |
| page | GET | `/api/sync` | `src/page/settings-api.ts:53` | inline { enabled, stale?, store?, status: null or {...} } | `as` cast |
| page | POST | `/api/templates/{action}/preview` | `src/page/settings-api.ts:92` | ReturnType<SettingsApi['preview']> | `as` cast |
| page | GET | `/api/views` | `src/page/views-api.ts:43` | { views: ListedView[] } | `as` cast |
| page | PUT | `/api/views/{name}` | `src/page/views-api.ts:44` | none | body not read |
| page | DELETE | `/api/views/{name}[?source=shared]` | `src/page/views-api.ts:45` | none | body not read |
| page | POST | `/api/views/{name}/publish` | `src/page/views-api.ts:46` | none | body not read |
| page | GET | `/api/me/viewer` | `src/page/views-api.ts:47` | Viewer | `as` cast |
| page | GET | `/api/host-appearance` | `src/page/host-dark-query.ts:15` | 'light' or 'dark' or null | hand-written guard | (deleted in the v2 cutover)
| page | GET | `/api/t3-theme` | `src/page/t3-theme.ts:10` | theme id string or null | hand-written guard | (deleted in the v2 cutover)
| page | GET | `/api/system/activity` | `src/page/components/activity-strip.tsx:130` | { machines: MachineActivity[]; expected?: string[] } | `as` cast | (deleted in the v2 cutover)
| page | POST | `/api/presence` | `src/page/presence.ts:54` | none | body not read |
| page | GET | hub `/api/rows/{id}/lifecycle` | `src/page/story-lifecycle-api.ts:82` (`loadStoryLifecycle`, called from `src/page/components/story-path.tsx`) | StoryLifecycleResponse | hand-written guard (`isStoryLifecycle`) |
| page | GET | hub `/api/lifecycle` | `src/page/story-lifecycle-api.ts:91` (`loadLifecycleSummary`, called from `src/page/components/flow-view.tsx`) | LifecycleSummary | hand-written guard (`isLifecycleSummary`) |
| frame | GET | hub `/api/frame/supply` | `src/frame/serve.ts:164` | FrameSupply | hand-written guard |
| frame | GET | hub `/api/frame/tokens` | `src/frame/serve.ts:166` | FrameTokens | hand-written guard |
| frame | GET | hub `/api/limits/usage` | `src/frame/serve.ts:168` | pause times of `limits.machine` and `limits.total` (`limitsOf`, `:119-121`) | hand-written guard |
| frame | GET | hub `/api/rows` and `/api/system/health` | `src/frame/serve.ts:151,156` | FrameSources['rows'] | hand-written guard |
| frame | GET | hub `/api/system/activity` | `src/frame/serve.ts:169` | FrameSources['activity'] | hand-written guard |
| frame | GET | hub `/api/env`, `/api/repos/autostart` and `/api/bugs?repo=<repo>` | `src/frame/serve.ts` (`pollOnce`) | EnvView fields, repos, BugList `listed` | hand-written guards `isEnvBody`, `reposOf` (#3322) |
| frame | GET | hub `/api/frame/closes` | `src/frame/serve.ts:180` | Array<{ closedAt: string }> | hand-written guard |
| frame | POST | hub `/api/limits:autostart` | `src/frame/serve.ts:267` | none (body forwarded as text to the kiosk) | body not read |
| frame-own | GET | `/frame.json` (frame server, not the hub) | `src/frame/page/main.ts:40` | Frame | hand-written guard |

Notes on the table:

- A guard in the frame checks top-level fields only. `isRowsBody` (`src/frame/serve.ts:86`) checks `rows`, `health.asOf`, `health.unreachable` and `health.environmentLabels`, then `buildFrame` reads `row.state`, `row.closes` and `row.blockedBy` unchecked (`src/frame/build-frame.ts:110-111`, `src/frame/problems.ts:42-44`).
- `POST /api/limits:autostart` is called from the frame server (`src/frame/serve.ts:267`) on behalf of a kiosk browser `POST /autostart` at `src/frame/serve.ts:254`. No file under `src/frame/page/` posts to `/autostart` (`rg -n autostart src/frame/page` finds no match), so the frame's one write route has no in-repo browser caller.
- `GET /api/repos/{owner}/{name}` is called as `/api/repos/${repo}` (`src/page/settings-api.ts:94`) with the repo name unencoded. The prefs call encodes its key as `/api/me/prefs/${encodeURIComponent(key)}` (`src/page/settings-api.ts:67`).
- The error envelope differs by route: the action route answers `{ reason }` on 409 and `{ error }` elsewhere (`src/page/api.ts:29-34`); the other two `call()` copies read only `error` (`settings-api.ts:15`, `views-api.ts:34`).

## Routes the frame server answers itself

`GET /frame.json` (`src/frame/page/main.ts:40`, served at `src/frame/serve.ts:281`) and `POST /autostart` (`src/frame/serve.ts:254`) belong to the frame's own server and appear in no hub spec. `docs/architecture/modules/frame.md` lists them.

Query parameters match the spec for `project` (rows, templates, providers), `source` (view delete) and `format` (row log).

## Decisions the page re-derives

Each row names a place where the client computes state, actor, urgency or allowed actions from row fields or label text. "Server field" names where the value should come from. The server sends `presentation { section, need, label, expect, primary, actions[] }` and `annotations` today (`src/core/model.ts:572-567,535`); none of the fields in the last column exist yet.

| # | File:line | Client decision | Input it reads | Server field that should carry it |
|---|---|---|---|---|
| P1 | `src/page/rows-model.ts:67-72` | Row is addressed to someone else (actor) | `state.kind`, `presentation.section`, `state.facts.kind`, `reviewItems`; the comment at `:62-66` says "No core fact marks the move" | `presentation.actor` (`you`, `someone-else`, `nobody`) |
| P2 | `src/page/rows-model.ts:74-79` | A thread waits on a person | `state.work.ending.wait.kind === 'person'` | `presentation.actor` |
| P3 | `src/page/rows-model.ts:81-84` | A story is held by an outside reviewer | `facts.why.code === 'external'` | `presentation.actor` |
| P4 | `src/page/rows-model.ts:54,86-111` | Which of 8 lists a row sits in; `fix` and `stopped` needs go to "send back" | `presentation.section`, `need` | `presentation.list` (closed enum) |
| P5 | `src/page/rows-model.ts:57` and `src/page/suggestions.ts:68` | Urgency: row is HIGH. Two copies. | `presentation.label.includes('HIGH:')` | `presentation.urgent: boolean` | (deleted in the v2 cutover)
| P6 | `src/page/rows-model.ts:198-202` | Ack status string `needs-you:urgent` | P5 result | `presentation.urgent` |
| P7 | `src/page/rows-model.ts:326` | HIGH groups sort first inside `you:blocked` | P5 result | `presentation.urgent`, or a server sort key |
| P8 | `src/page/suggestions.ts:64-66` | A `standing` issue never earns a suggestion | `row.labels.includes('standing')` | `row.standing: boolean` or `presentation.suggestable` | (deleted in the v2 cutover)
| P9 | `src/page/suggestions.ts:56-62` | Suggestion kind `ask` or `blank` | `sectionIdOf(row)` equal to `you:blocked` or `you:ready` | `presentation.list` | (deleted in the v2 cutover)
| P10 | `src/page/suggestions.ts:104-178` | Ranking of "Suggested next": weights for unblocks, closes, HIGH, ask, epic finish, stale, new | `blockedBy` graph, `closes`, `annotations`, P5 | `GET /api/rows` `suggested: SubjectKey[]` with `reasons` (also lets the frame and a phone view use it) | (deleted in the v2 cutover)
| P11 | `src/page/row-format.ts:75-97` | State tone (colour class) | `presentation.section`, `need` | `presentation.tone` | (deleted in the v2 cutover)
| P12 | `src/page/row-format.ts:114-122` | State word, by splitting `presentation.label` on `:` and matching `MULTI_WORD_HEADS` (`:107`) | label text | `presentation.word` | (deleted in the v2 cutover)
| P13 | `src/page/row-format.ts:124-128` | State detail, by stripping the word off the label with a regex | label text | `presentation.detail` | (deleted in the v2 cutover)
| P14 | `src/page/row-format.ts:179-190` | Notes cell: drops a `blocked by` clause when `detail.includes(ref)`; filters `blockedBy` by `state !== 'closed'` | label text, `blockedBy` | `presentation.notes` (string) | (deleted in the v2 cutover)
| P15 | `src/page/action-outcome.ts:11-35`, `src/page/row-format.ts:169-176` | Where Open, Open PR, Open blocker, Open issue and Open epic go | `threadUrl`, `state.facts.prs[0]`, `facts.refs[0]`, `closes[0]`, `epic.url`; builds a GitHub URL from a ref at `row-format.ts:142-145` | `action.href` on each link action | (deleted in the v2 cutover)
| P16 | `src/page/row-actions.tsx:39` | Button text `Done` for `resume` while a thread waits on James | `state.work.ending.wait.kind === 'james'` | `action.label` | (deleted in the v2 cutover)
| P17 | `src/page/row-actions.tsx:201-202` | Tooltip text for `resume` and `approve` in the same state | same expression, third copy | `action.tip` | (deleted in the v2 cutover)
| P18 | `src/page/use-picker-page.ts:445-446` | A James-approve press runs in the foreground, others in the background | same expression, fourth copy, plus `ACTION_SPEC[op].pending` | `action.pending` |
| P19 | `src/page/use-picker-page.ts:451-455` | Which PR's head SHA a story Merge sends: finds PRs whose `closes` names the story, then matches the thread's `WAITING ON` text with `matchesJamesPr` (imported from `src/core/present.ts`) | `closes`, `state.work.ending.text`, `headSha` | `action.args.headSha` on the story's merge action |
| P20 | `src/page/row-grammar.ts:27-29` | Row is queued | `presentation.actions.some(a => a.op === 'move-to-top')` | `annotations.queued` | (deleted in the v2 cutover)
| P21 | `src/page/rows-model.ts:351-365`, `src/page/project-summaries.ts:24-37` | "Needs you" count, "N ready, N running" line, per-project ready and total counts | `presentation.section`, P4 | `health.counts` per project (the hub already computes `projectSummaries` for `GET /api/repos/projects`, `packages/hub/src/settings-services.ts:154`) |
| P22 | `src/page/dag.ts:183,377` | A story is startable; per-epic ready count | `plainAction(row, 'start')` | `row.startable` | (deleted in the v2 cutover)
| P23 | `src/page/page-state.ts:401-409` | A press has "landed" when the section changed; a repeat press is held for 10 s | `presentation.section` before and after, a local clock | `row.launch` (server-held pending marker) |
| P24 | `src/page/settings-api.ts:51-90` | Per-repo GitHub read health, joined from four scattered `/api/sync` fields | `status.repos`, `failing`, `rateLimited` | `GET /api/sync` `repos[]` as one row per repo |
| P25 | `src/page/rows-model.ts:113-115,463-472`, `src/page/row-format.ts:148-151`, `src/page/settings-api.ts:29` | Issue number, ref and epic title parsed out of `key` and `title` (`#(\d+)$` regex; `^EPIC:` strip) | `key`, `title` | `row.number` (exists), `row.ref`, `row.epic.titleRest` | (deleted in the v2 cutover)

Count: 25 page decisions. P16, P17, P18 and P19 repeat one predicate (`state.kind === 'busy' && work.kind === 'ended' && ending.kind === 'waiting-on' && wait.kind === 'james'`); `rg -c "wait\.kind === 'james'" src` finds it in `src/core/present.ts`, `packages/hub/src/rows/page-rows.ts`, `src/page/row-actions.tsx` (2) and `src/page/use-picker-page.ts` (2).

### Decisions the frame re-derives

| # | File:line | Frame decision | Server field that should carry it |
|---|---|---|---|
| F1 | `src/frame/build-frame.ts:105-127` | Frame state (`working`, `waiting`, `stalled`, `failed`, `blocked`, `idle`) from `row.state.work.kind` and `blockedBy` | `presentation.stateCode` on `GET /api/rows` |
| F2 | `src/frame/problems.ts:41,51` | Problem kind: `ci` from `facts.why.includes('checks')`; `waiting`, `stalled`, `failed` from the F1 state | `GET /api/frame/problems`, or `presentation.problem` |
| F3 | `src/frame/build-frame.ts:94-96` | Environment id from a host name (`split('.')`, `replace(/-\d+$/, '')`) | `health.environments[].id` (exists as `environmentLabels` keys) |
| F4 | `src/frame/page/status.ts:42-55` | Status band kind and words (Stopped, Needs you, Healthy and moving) with thresholds `STOPPED_AFTER_S` 5 min (`:22`) and `POLL_STALE_MS` 60 s (`:24`) | `frame.status { word, label, tone }` |
| F5 | `src/frame/page/view.ts:175,181,192,214,233` | Tile and bar tones from fixed cut-offs (runway 6 h and 3 h, token left 40 % and 15 %, pace diff 0) | `frame.supply.tone`, `frame.pace.tone`, `frame.tokens[].tone` |

Count: 5 frame decisions, 30 in total.

## Direct storage

The page reads and writes `localStorage` through a `Storage` interface and mirrors it to the hub. The frame uses none. `rg -n "sessionStorage|indexedDB|document\.cookie|caches\." src/page src/frame` finds no code use.

| File:line | Access | Key | Hub copy |
|---|---|---|---|
| `src/page/page-state.ts:157-160` | `defaultStorage()` returns `localStorage`, or a no-op store when it is undefined | all keys below | none by itself |
| `src/page/main.tsx:42-45` | `Object.keys(localStorage)` sweeps every key into the initial snapshot | every key | seeds `prefStorage` |
| `src/page/pref-storage.ts:31-53` | `mirror.setItem` on every write; `put` sends `PUT /api/me/prefs/{key}` except for `picker:cache` (`:44`) | every key | `/api/me/prefs` |
| `src/page/payload-cache.ts:50,69` | read and write of the full row payload | `picker:cache` | none (browser only, by design, `pref-storage.ts:44`) |
| `src/page/ack-store.ts:20,45,64,69` | acks and per-project baselines | `picker:acks`, `picker:ack-projects` | `/api/rows/seen` (`seen-sender.ts`) |
| `src/page/new-clicked-store.ts:16,24,33,41` | New markers | `picker:newClicked`, `picker:newCleared` | `/api/rows/seen` |
| `src/page/theme-pref.ts:34-35,44,51,61,68-69` | theme, appearance and last T3 theme | `picker.theme`, `picker.appearance`, `picker.t3Theme` | `/api/me/prefs` | (deleted in the v2 cutover)
| `src/page/components/theme-picker.tsx:144,154,158` | writes `THEME_KEY` and `APPEARANCE_KEY` directly, not through `saveThemePref` | `picker.theme`, `picker.appearance` | `/api/me/prefs` |
| `src/page/theme-bootstrap.ts:16` | inline script in the HTML head reads `localStorage.getItem('picker.theme')` and `'picker.appearance'` before first paint | same | none |
| `src/page/project-select.ts:35,53` | project selection | `picker.projects` | `/api/me/prefs` |
| `src/page/view-pref.ts:15,20,28,33,38,43,50,54` | group-by, view, view epic, row log toggle | `picker.groupBy`, `picker.view`, `picker.viewEpic`, `picker.rowLog` | `/api/me/prefs` |
| `src/page/provider-pref.ts:102,114,118,139,143,148,154` | model selection and runtime mode | `picker.modelSelection`, `picker.runtimeMode` | `/api/me/prefs` | (deleted in the v2 cutover)
| `src/page/environment-pref.ts:25,31` | start environment per repo | `startEnvironment:<repo>` | `/api/me/prefs` |
| `src/page/page-state.ts:447` | `storage.setItem` of every pref the hub returns, except seen keys | all non-seen keys | reads `/api/me/prefs` |

File reads in the frame: `src/frame/serve.ts:7-8,180,310` read the asset files and the kiosk token file (`readFileSync(tokenArg ?? DEFAULT_TOKEN_FILE)`). `src/frame/build-bundle.ts:4` copies files at build time. These run in the frame server process, not in a browser.

Gaps against the target (every interface reads and writes through the hub only):

1. The page keeps a second, authoritative-looking copy of 13 key families in `localStorage` and reads them before the hub answers (`main.tsx:42`, `theme-bootstrap.ts:16`).
2. `picker:cache` holds megabytes of row data in `localStorage` for first paint (`payload-cache.ts:68`); the hub never sees it.
3. Two write paths exist for the theme keys (`theme-picker.tsx:144-158` and `theme-pref.ts:67-69`).
4. The frame server reads the kiosk token from disk (`serve.ts:310`); the hub does not own that file.
