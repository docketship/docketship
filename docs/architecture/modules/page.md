# page: the React picker the hub serves to T3 Code, plus the Settings and Setup pages, rendering rows and posting one action per button

Paths: `src/page/` (78 TypeScript files, 7 CSS files), `src/page/components/` (12 files), `src/page/components/ui/` (Base UI wrappers)
Size: 10,891 TypeScript source lines in 78 files and 2,490 CSS lines in 7 files; tests 66 unit files and 3 integration files import `src/page/`, 0 contract files (`rg -l "src/page/" tests/<dir>`).

One bundle (`vite.config.ts:31`, entry `src/page/main.tsx`) holds the page apps. `main.tsx` picks the app by `location.pathname`: `/setup` renders `SetupPage`, `/settings` renders `SettingsPage`, `/merge-lane` renders `MergeLanePage`, `/rows` renders the row table picker, `/v2`, `/v2/rows`, `/v2/priority`, `/v2/stats`, `/v2/setup`, `/v2/lessons`, `/v2/merge-lane`, `/v2/scorecard` and `/v2/needs` render `V2App` (`src/page/v2/router.tsx`), which swaps those nine pages in one document on a nav click, any other path renders the section-card home (`src/page/main.tsx:62-154`). The hub and the root files also import page files for their own use (listed under Depends on). (deleted in the v2 cutover)

## Inputs

| Input | Format | Entry point |
|---|---|---|
| The hub's `GET /api/rows`, `GET /api/system/health` and `api/rows` socket events (#2113, `src/page/hub-reads.ts`), plus the hub's `GET /api/build` (`packages/hub/src/page.ts:304`) | `PageRowsPayload`, `PageRowsDiff` (`src/core/page-rows-types.ts:143-157`); cast with `as`, no schema | `src/page/api.ts:49,52` (`loadHubRows`, `connectRows`) |
| 46 other method plus path pairs (prefs, seen, providers, templates, limits, repos, setup, views, activity, host-appearance, t3-theme) | per-call TS types, 32 casts, 3 hand guards | table in [client-api-usage.md](../client-api-usage.md) |
| Cached payload from the previous visit | `{ rows, health }` JSON in `localStorage['picker:cache']`, shape-checked by hand (`payload-cache.ts:22`) | `src/page/payload-cache.ts:49` |
| `localStorage` (13 key families) | strings, parsed per key | `src/page/page-state.ts:157-160`, `src/page/main.tsx:42` | (deleted in the v2 cutover)
| `<html data-host-appearance>` and inline theme script | string `light` or `dark`; ids from `acceptedThemeIds` | `src/page/theme-bootstrap.ts:16`, `src/page/html.ts` |
| Keyboard (`Enter`, `s`, `r`, arrows) | `KeyboardEvent.key` | `src/page/rows-model.ts:728` (`keyAction`) | (deleted in the v2 cutover)
| Browser clock and `document.visibilityState` | `browserNow()`, `visibilitychange` | `src/adapters/browser.ts`, `src/page/presence.ts:30` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| One action per press: `POST /api/rows/{subject}/actions` with `{ op, ...args, requestId }` | `ActArgs` (`page-state.ts:66`), `ActResponse` (`page-state.ts:99`) | `src/page/hub-writes.ts:101-130` (called from `src/page/api.ts:82`) |
| Preference writes `PUT /api/me/prefs/{key}` (retried, latest value only) | `{ value: string }` | `src/page/pref-sender.ts`, `src/page/api.ts:95` |
| Ack and New writes `POST /api/rows/seen` | `{ kind, entries }` | `src/page/seen-sender.ts`, `src/page/hub-writes.ts:138` |
| Visibility heartbeat `POST /api/presence` every 20 s | `{ clientId, visible }` | `src/page/presence.ts:54` |
| Settings writes (templates, model-select, limits, repos, repos/autostart) and Setup writes | JSON bodies, no schema | `src/page/settings-api.ts`, `src/page/setup-api.ts` |
| Saved-view writes (`PUT`, `DELETE`, `POST publish`) | `ViewSnapshot` (`page-state.ts:589`) | `src/page/views-api.ts:44-46` |
| Rendered DOM and 8 CSS files | React tree | `src/page/main.tsx:62-149` | (deleted in the v2 cutover)
| Sentry events when `SENTRY_DSN` was set at build time | `@sentry/browser` | `src/page/sentry.ts` |
| `localStorage` writes | see client-api-usage.md "Direct storage" | `src/page/pref-storage.ts:53-75` |

## Formats

| Type | Defined | Runtime check at the boundary |
|---|---|---|
| `PageRow`, `PageHealth`, `PageRowsPayload`, `PageRowsDiff` | `src/core/page-rows-types.ts` (types only) | None on the network path. `payload-cache.ts:22` checks the cached copy by hand. |
| `Row`, `Presentation`, `Action`, `ActionOp` | `src/core/model.ts:572,561` | None. The page imports the type (and values: see Clarity). |
| `ThreadResult` | `src/launch/start.ts:124` on the server; `src/page/page-state.ts:84` in the page | Defined twice; no check. |
| `ProjectSummary` | `src/config/project-path.ts:4` (server) and `src/page/project-summaries.ts:11` (page) | Defined twice. |
| `Viewer` | `src/page/views-api.ts:11`, `src/core/addressee.ts:6`, `src/onboard/github.ts:9` | Three definitions; no check. |
| `MachineActivity` | `src/page/components/activity-strip.tsx:5`; server copy `src/activity/sample.ts:43`; frame copy inline in `src/frame/build-frame.ts:78` | Three shapes. | (deleted in the v2 cutover)
| `SeenSnapshot` | `src/page/seen-model.ts:11`, imported by the server (`src/state/seen-store.ts:3`) | None; one definition shared. |
| `ProvidersPayload` | `src/page/provider-pref.ts:47` | Cast; the server builds it separately. |
| Error body | `{ reason }` on 409 and `{ error }` elsewhere (`api.ts:29-34`) | Read by hand in six `call()` copies. |

Zod appears nowhere in `src/page/` (`rg "from 'zod'" src/page` finds no match), but `src/page/components/row.tsx:4` and `src/page/row-actions.tsx:13` import the value `ACTION_GROUPS` from `src/core/model.ts`, which imports zod at line 3. `src/page/use-picker-page.ts:61` imports `matchesJamesPr` from `src/core/present.ts`, which imports `src/core/model.ts` at line 5. The import graph therefore reaches zod; this review did not build the bundle to measure it. (deleted in the v2 cutover)

## Depends on, used by

- Imports from (`rg "from '(\.\./)+" src/page`): `src/core/model.ts` (type and value), `src/core/action-spec.ts` (value: `ACTION_SPEC`, `isLaunchOp`), `src/core/present.ts` (value: `matchesJamesPr`), `src/core/page-rows-types.ts` and `src/core/page-rows-diff.ts` (value: `applyPageRowsDiff`), `src/model-select/cell-problem.ts`, `lane.ts`, `types.ts` (values), `src/limits/store.ts`, `src/config/config.ts`, `src/config/project-path.ts`, `src/host/tailnet-access.ts`, `src/onboard/types.ts` (types), `src/adapters/browser.ts`, `src/util/errors.ts`, `src/version.ts` (`html.ts` only, server-side render).
- Imported by (`rg "from '(\./|\.\./)+page/" src packages/*/src`): `packages/hub/src/page.ts` (`html.ts`, `layout-css.ts`, `theme-css.ts`), `packages/hub/src/rows/page-rows.ts` and `packages/hub/src/settings-services.ts` (`project-summaries.ts`), `packages/hub/src/row-writes.ts` and `src/state/seen-store.ts` (`seen-model.ts`), `src/config/saved-view.ts` (`view-ids.ts`), `src/host/theme-setup.ts` (`t3-synced.ts`, `theme-palettes.ts`), `src/adapters/design-render.ts` (`html.ts`, `layout-css.ts`, `theme-css.ts`).
- `src/frame/page/` does not import `src/page/`.

## Documented

| Doc | Matches the code? |
|---|---|
| `reqts/picker-page-rows.md` ("PageRow", line 31: "the page never needs a second source") | Row fields match `page-rows-types.ts`. The page still re-derives state, see client-api-usage.md P1-P25. |
| `reqts/row-actions-ux.md` (§3 pending patterns) | `page-state.ts:395-409` and `use-picker-page.ts:445-468` implement it. |
| `reqts/suggested-next.md:36-38` (weights `unblocks` 10, `HIGH` 50) | Matches `src/page/suggestions.ts:36-45`. | (deleted in the v2 cutover)
| `reqts/picker-switcher-and-theme.md:19` (six themes, light and dark) | Not re-checked beyond `theme-palettes.ts` existing. |
| `reqts/onboarding-wizard.md` | `setup-page.tsx` and `setup-api.ts` exist; its 7 methods (`src/page/setup-api.ts:11-17`) each call `hubMachine().setup` (`src/page/setup-api.ts:5-9`) and throw when the shell names no hub. The hub's setup routes are `/api/setup` and `/api/setup:apply-repos`, `:apply-repo-setup`, `:record-choice`, `:sign-in`, `:apply-first-view` (`packages/hub/openapi.yaml:5220-5181`). `src/page/main.tsx:67` renders `HubSetupPage` when a hub is present and `SetupPage` otherwise. | (deleted in the v2 cutover)
| Comment `src/page/row-format.ts:68-69`: "nothing below decides what a row offers or what state it is in" | Drifted. `row-format.ts:75` (`rowTone`), `:114` (`stateWord`, splits the label on `:`), `:124` (`stateDetail`) and `:179` (`noteOf`) decide state text and tone. | (deleted in the v2 cutover)
| Comment `src/page/page-state.ts:50`: "No DOM, no React, no zod or node imports here" | Partly drifted. `page-state.ts` has no zod import, but it imports `src/core/page-rows-diff.ts` (value) and `rows-model.ts`, whose imports reach `src/core/` values. |
| Comment `src/page/api.ts:11-13` ("every method a thin fetch/EventSource wrapper") | `settings-api.ts:51-90` joins and reshapes the `/api/sync` body, so it is not thin. |

Prior review `docs/analysis/2026-10-29-v1-architecture-review.md` items, verified against the code today:

| Item | Claim | Today |
|---|---|---|
| 13 | Page re-derives decisions; "waits on James" exists six times; `isHigh` is a label match | Still true. `wait.kind === 'james'` appears on 7 lines in 5 files (`rg -c "wait\.kind === 'james'" src`), 4 of them in the page. `isHigh` exists in two page files (`rows-model.ts:57`, `suggestions.ts:68`). |
| 14 | 30 casts; `LAUNCH_OPS` defined three times; page may not import `core/model.ts` | Casts: 32 on the network path. `LAUNCH_OPS` has one definition (`src/core/action-spec.ts:100`) and the page imports it. The page now imports `core/model.ts` values, so the zod-avoidance premise no longer holds. |
| 19 | Resilience rebuilt six times; `usePickerPage` 65 hook calls; `row.tsx` 655 lines, 20 props; `styles.css` 2,106 lines | `use-picker-page.ts` 664 lines with 33 `useState/useEffect/useCallback/useMemo/useRef/useReducer` calls. `row.tsx` 678 lines, `RowProps` 20 props (`row.tsx:20-51`). CSS is 7 files, `styles.css` 277 lines. Retry code: `retry-after.ts` 66, `pref-sender.ts` 50, `seen-sender.ts` 72, `api.ts` 154 lines. |

## Clarity

Grade 3 of 5. Names and file layout are readable and the folder has no test-mode branches (`rg "NODE_ENV|import\.meta\.env|process\.env|VITEST" src/page` finds nothing). Four problems lower the grade.

1. The page decides what the server should send. 25 re-derived decisions are listed in client-api-usage.md. `sectionIdOf` (`src/page/rows-model.ts:86-111`) reads 4 facts to place a row in one of 8 lists, and its comment at `:62-66` says no core fact marks the case it reconstructs. (deleted in the v2 cutover)
2. Label text is parsed. `stateWord` splits `presentation.label` on `:` (`src/page/row-format.ts:118`) and matches `MULTI_WORD_HEADS` (`:107`). `isHigh` tests `label.includes('HIGH:')` twice (`rows-model.ts:57`, `suggestions.ts:68`). (deleted in the v2 cutover)
3. File and closure size. Ten files exceed 300 lines (list under Lean-down). `src/page/use-picker-page.ts` holds 33 hook calls and an `act` callback that starts at `:425` and carries the press pattern, head SHA and environment logic. `Row` takes 20 props (`components/row.tsx:20-51`).
4. Stringly-typed and copied code. The `call()` helper exists 6 times (`api.ts:18`, `bug-api.ts:20`, `hub-machine.ts:21`, `priority-api.ts:15`, `settings-api.ts:12`, `views-api.ts:28`). The predicate `state.kind === 'busy' && work.kind === 'ended' && ending.kind === 'waiting-on' && wait.kind === 'james'` appears 4 times in the page. `SUGGESTION_TEXT_OPS` (`suggestions.ts:53`) copies `INPUT_OPS` from `row-actions.tsx`, held equal by a test. Theme keys have two writers (`theme-picker.tsx:144-158`, `theme-pref.ts:67-69`).

## Tests

At the HTTP or port boundary (a fake `fetch` or `PageApi`, no internals):

- `tests/unit/api.test.ts`, `page-api-row.test.ts`, `page-api-retry.test.ts`, `page-stream-reconnect.test.ts`, `settings-api-sync-health.test.ts` drive the real `api` and `settingsApi` against a stubbed `fetch`.
- `tests/integration/hub/hub-page.test.ts` asks the hub for the HTML and assets (`tests/integration/page-routes.test.ts` (deleted in #2368) asked the bridge).
- `tests/unit/page-app-rows.test.tsx`, `page-rows-hook.test.ts`, `page-row-actions.test.tsx`, `setup-page.test.tsx`, `settings-page.test.tsx` render the app against `tests/helpers/page-harness.tsx`. (deleted in the v2 cutover)

No test runs the page's API client against a running hub, so no test checks that a cast type matches a real response. The gap is the reason for the 32 casts.

Test internals and prune candidates:

| Test | Reason |
|---|---|
| `tests/unit/rows-model-import-edge.test.ts` (deleted in #2252) | Walked relative imports with a regex to check what `vitest related` follows; it tested the test runner, not the page. |
| `tests/unit/styles-tone.test.ts` (deleted in #2252), `select-popup-styles.test.ts`, `theme-styles.test.ts` and `styles-coverage.test.ts` (also deleted in #2252) | Read CSS files and matched selector strings (`tests/helpers/page-css.ts`); failed on a rename, passed on a visual regression. |
| `tests/unit/layout-css.test.ts` (254) | Asserts template strings from `layout-css.ts`; 5 exports in that file have only this test as importer. |
| Tests for the 5 functions with no caller in `src/` (`saveThemePref`, `moveSelection`, `layoutAt`, `titleWidth`, `initialSelection`) | They keep dead code alive. |
| `tests/unit/page-row-expand.test.tsx` (25 matching lines), `page-row-actions.test.tsx` (22), `page-keyboard-and-pickers.test.tsx` (18), `page-dependency-and-live-reload.test.tsx` (18), `api.test.ts` (18) | Lines matching `rg -c "toHaveBeenCalled|mock\.calls|vi\.spyOn"`. Some of these assert a mock's call count where a DOM or request-body assertion exists; this review did not read each one. | (deleted in the v2 cutover)

## Lean-down

Method: each export's declaration was found with `rg -n "^export (async )?(function|const|let|class|interface|type|enum) <name>" src/page`; then `rg -l -w <name> src tests` counted files other than the declaring file. Columns: `rg -w <name> src` match lines (all files, own included), other `src/` files that match, test files that match. A word match in another file counts as an importer, so these lists can miss an unused export that shares a common word with another symbol.

Components over 300 lines (`wc -l`):

| File | Lines | Note |
|---|---|---|
| `src/page/rows-model.ts` | 728 | Lists, sorts, filters, epics, views, keys, ack and chains in one file (50 exports). |
| `src/page/components/row.tsx` | 678 | `Row` plus expand panel, ask text, log; 20 props. | (deleted in the v2 cutover)
| `src/page/use-picker-page.ts` | 664 | One hook, 33 hook calls. |
| `src/page/page-state.ts` | 650 | Reducer-style state plus ack, selection, views (44 exports). |
| `src/page/row-actions.tsx` | 556 | Cell buttons, menu, input ops. |
| `src/page/app.tsx` | 486 | Layout, toasts, banners, all lists. | (deleted in the v2 cutover)
| `src/page/dag.ts` | 441 | Graph build, layers, epic map. |
| `src/page/components/header.tsx` | 438 | Header, model picker, policy text. | (deleted in the v2 cutover)
| `src/page/action-ui.ts` | 350 | Label, tip and icon table per op. |
| `src/page/components/dag-view.tsx` | 338 | Graph render. | (deleted in the v2 cutover)

Exports with no importer in `src/` or `tests/` (29; each is a type or props interface; drop the `export`):

| File | Export | `rg -w` src matches | Other src files | Test files |
|---|---|---|---|---|
| `use-saved-views.ts` | `SavedViews` | 2 | 0 | 0 |
| `use-theme-sync.ts` | `ThemeSyncState` | 3 | 0 | 0 |
| `use-theme-sync.ts` | `ThemeSyncDeps` | 2 | 0 | 0 |
| `row-grammar.ts` | `ActionLayout` | 2 | 0 | 0 |
| `page-state.ts` | `Block` | 8 | 0 | 0 |
| `page-state.ts` | `ViewMode` | 6 | 0 | 0 |
| `dag.ts` | `Dag` | 7 | 0 | 0 |
| `dag.ts` | `LayoutItem` | 5 | 0 | 0 |
| `dag.ts` | `EpicMap` | 3 | 0 | 0 |
| `dag.ts` | `StoryGraph` | 2 | 0 | 0 |
| `project-select.ts` | `Known` | 4 | 0 | 0 |
| `project-select.ts` | `KnownProject` | 3 | 0 | 0 |
| `rows-model.ts` | `SectionGroup` | 4 | 0 | 0 |
| `rows-model.ts` | `ChainPosition` | 4 | 0 | 0 |
| `rows-model.ts` | `KeyAction` | 2 | 0 | 0 |
| `app.tsx` | `AppProps` | 2 | 0 | 0 |
| `components/activity-strip.tsx` | `StripMachine` | 5 | 0 | 0 |
| `components/activity-strip.tsx` | `HoverRead` | 4 | 0 | 0 |
| `setup-page.tsx` | `SetupPageProps` | 2 | 0 | 0 |
| `theme-palettes.ts` | `PageTheme` | 2 | 0 | 0 |
| `components/suggested-next.tsx` | `SuggestedNextProps` | 2 | 0 | 0 |
| `provider-pref.ts` | `AutoTable` | 4 | 0 | 0 |
| `components/col-heads.tsx` | `ColHeadsProps` | 3 | 0 | 0 |
| `components/dag-view.tsx` | `DagViewProps` | 2 | 0 | 0 |
| `components/saved-view-controls.tsx` | `SavedViewControlsProps` | 2 | 0 | 0 |
| `components/chip-row.tsx` | `ChipRowProps` | 2 | 0 | 0 |
| `action-outcome.ts` | `ActionOutcome` | 2 | 0 | 0 |
| `components/header.tsx` | `HeaderProps` | 6 | 0 | 0 |
| `components/theme-picker.tsx` | `ThemePickerProps` | 2 | 0 | 0 |

Exports whose only importer is a test (32; 5 of them, `saveThemePref`, `moveSelection`, `layoutAt`, `titleWidth`, `initialSelection`, have 1 match in `src/`, the declaration, so no production code calls them):

| File | Export | `rg -w` src matches | Other src files | Test files |
|---|---|---|---|---|
| `theme-pref.ts` | `saveThemePref` | 1 | 0 | 1 |
| `theme-pref.ts` | `resolveAppearance` | 2 | 0 | 1 |
| `seen-sender.ts` | `SEEN_RETRY_MAX_MS` | 3 | 0 | 1 |
| `view-ids.ts` | `VIEW_IDS` | 2 | 0 | 1 |
| `seen-model.ts` | `SeenEntries` | 5 | 0 | 1 |
| `page-state.ts` | `moveSelection` | 1 | 0 | 1 |
| `layout.ts` | `layoutAt` | 1 | 0 | 1 |
| `layout.ts` | `titleWidth` | 1 | 0 | 1 |
| `dag.ts` | `NO_EPIC` | 5 | 0 | 1 |
| `dag.ts` | `layerDepths` | 4 | 0 | 1 |
| `dag.ts` | `layoutLayers` | 3 | 0 | 1 |
| `layout-css.ts` | `GROUPED_WIDE_TEMPLATE` | 2 | 0 | 2 |
| `layout-css.ts` | `ENV_START_EXTRA_PX` | 3 | 0 | 1 |
| `layout-css.ts` | `QUEUED_EXTRA_PX` | 2 | 0 | 1 |
| `layout-css.ts` | `withActionTrack` | 3 | 0 | 1 |
| `layout-css.ts` | `withEnvStartTrack` | 3 | 0 | 1 |
| `project-select.ts` | `ALL_SELECTION` | 8 | 0 | 1 |
| `rows-model.ts` | `computeChains` | 2 | 0 | 1 |
| `rows-model.ts` | `rowMatchesFilter` | 2 | 0 | 1 |
| `rows-model.ts` | `ViewBlock` | 3 | 0 | 1 |
| `rows-model.ts` | `initialSelection` | 1 | 0 | 1 |
| `components/activity-strip.tsx` | `machineLabel` | 5 | 0 | 1 |
| `components/activity-strip.tsx` | `stripMachines` | 2 | 0 | 1 |
| `components/activity-strip.tsx` | `yMax` | 2 | 0 | 1 |
| `components/activity-strip.tsx` | `agoLabel` | 2 | 0 | 1 |
| `components/activity-strip.tsx` | `nearestSamples` | 2 | 0 | 1 |
| `components/activity-strip.tsx` | `linePoints` | 2 | 0 | 1 |
| `setup-page.tsx` | `SetupData` | 3 | 0 | 1 |
| `pref-sender.ts` | `PREF_RETRY_MAX_MS` | 3 | 0 | 1 |
| `components/row.tsx` | `RowProps` | 4 | 0 | 1 |
| `action-outcome.ts` | `linkFor` | 2 | 0 | 1 |
| `action-outcome.ts` | `ActionContext` | 2 | 0 | 1 |

Total unused-outside-own-file exports: 61 (29 with no importer, 32 test-only), out of 383 exports in `src/page/`. The prior review's "about 60" matches.

Other deletion candidates:

| Candidate | Evidence |
|---|---|
| `settings-api.ts:33-34` `loadPrefs` and `savePref` duplicate `api.ts:150-151` | Both are live: `settings-auto-match-card.tsx:11,15` calls the settings copy. Merge into one client. |
| `settings-api.ts:35` `viewer` duplicates `views-api.ts:47` | `settings-access-cards.tsx:12` and `use-saved-views.ts:41` each call one copy. Merge. |
| `theme-pref.ts:67` `saveThemePref` | 1 match in `src/`; `theme-picker.tsx:144-158` writes the same keys directly. |
| Five other `call()` copies (all `src/page` files but `api.ts`) | Same job as `api.ts:16`; keep one. |
| `project-summaries.ts` `ProjectSummary` | Second definition beside `src/config/project-path.ts:4`. |

## Questions for James

1. Should the hub send `presentation.actor`, `list`, `urgent`, `word`, `tone` and `action.label/tip/href` (client-api-usage.md P1-P25), so the page stops deriving them?
2. Should the page read preferences only through `/api/me/prefs` and drop `localStorage` (13 key families), accepting a flash of default theme on first paint?
3. Should one zod-free or valibot schema module validate `GET /api/rows`, the stream events and the action response, replacing the 32 casts?
4. Is the row cache `picker:cache` (megabytes in `localStorage`) worth keeping, given the hub answers `GET /api/rows` on load?
5. Should `GET /api/repos/projects` and `src/page/project-summaries.ts` become one server-computed list the page reads, removing the page copy at `page-state.ts:291`?
