# frame: a separate LAN process that polls the hub every 15 s and serves a read-only wall dashboard (PF1007L, Android 6) with one write route, pause autostart

Paths: `src/frame/` (`serve.ts`, `build-frame.ts`, `board.ts`, `home.ts`, `problems.ts`, `pace.ts`, `supply.ts`, `probe.ts`, `build-bundle.ts`), `src/frame/page/` (browser bundle: `main.ts`, `page.ts`, `view.ts`, `overlays.ts`, `qr.ts`, `status.ts`, `app.css`, `index.html`)
Size: 2392 TypeScript lines in 15 files (server side 1290 in 9 files; browser side 1102 in 6 files), plus 138 CSS lines and 13 HTML lines; tests 6 unit files and 5 integration files import `src/frame/`, 0 contract files (`rg -l "src/frame/" tests/<dir>`).

Code in this directory runs in three places. `supply.ts` runs inside the hub (`packages/hub/src/frame-service.ts:6` imports `buildSupply`). `serve.ts`, `build-frame.ts`, `problems.ts` and `pace.ts` run in the `docketship frame` process (`src/cli/commands.ts:108`). `src/frame/page/` runs in the frame's browser. `probe.ts` serves `GET /probe` on the same app (`serve.ts:249`) and as its own `docketship frame-probe` server (port 8975).

## Inputs

| Input | Format | Entry point |
|---|---|---|
| `GET /api/rows` and `GET /api/system/health` from the hub every 15 s (#2113; `--hub`, `--hub-token-file`, or `DOCKETSHIP_HUB_URL` and `DOCKETSHIP_HUB_TOKEN`) | `FrameSources['rows']`, a `Pick<PageRow, ...>` list plus `health`; guard `isRowsBody` checks 4 top-level fields | `src/frame/serve.ts:127,56` |
| `GET /api/system/activity` | `FrameSources['activity']`; guard `isActivityBody` checks `machines` is an array | `src/frame/serve.ts:127,60` |
| `GET /api/limits/usage` and, for each other machine of `/api/env`, `GET /api/limits/usage?machine=<name>` (#3517) | `FrameSources['limits']` and `['machineLimits']`; `Frame.autostart.machines` holds each machine's pause by environment id, and a failed read leaves that machine out | `src/frame/serve.ts:219` (`machineLimitsOf`) |
| `GET /api/frame/supply`, `/api/frame/tokens`, `/api/frame/closes` on the hub | `FrameSupply`, `FrameTokens`, `Array<{ closedAt }>`; hand guards `isSupplyBody`, `isTokensBody`, `closesOf`; a failure leaves the field null | `src/frame/serve.ts:164,165,179` |
| `GET /api/runway?series=24h` on the hub (#3326) | `RunwayBody` (accounts and per-key 24 h series); hand guard `isRunwayBody`; `runwayOf` keeps each Claude account's newest 288 points as percent of the 7-day window left; a failure leaves `runway` null | `src/frame/serve.ts:95` (`isRunwayBody`) |
| `GET /api/env`, `GET /api/autostart-repos` and `GET /api/bugs?repo=<repo>` on the hub (#3322) | the home's summary inputs; guard `isEnvBody`, `reposOf`; the needs-you rows come from the rows read above (`presentation.section`); a failed env read leaves `home` null, a failed bug read counts 0 | `src/frame/serve.ts` (`pollOnce`), `src/frame/home.ts` (`homeOf`) |
| Kiosk browser `POST /autostart` | `{ scope: string, paused: boolean }` plus the kiosk cookie (or `k: token` in the body); checked by hand | `src/frame/serve.ts` (`app.post(AUTOSTART_PATH)`) |
| Kiosk browser `GET /frame.json`, `GET /`, `GET /assets/*` (#3322) | the kiosk cookie `docketship-frame`, or `k=<token>` in the query; `GET /?k=<token>` sets the cookie (`HttpOnly`, `SameSite=Strict`) and redirects to `/`; 401 otherwise | `src/frame/serve.ts` (`createFrameApp`) |
| Kiosk browser `GET /probe` | none; the one route open without the credential | `src/frame/probe.ts` |
| CLI flags `--port`, `--hub`, `--hub-token-file`, `--assets`, `--pace-target`, `--token-file` | strings parsed by `flagValue`; defaults port 8975, token file `~/.config/docketship/frame-token` | `src/frame/serve.ts:495` (`frameMain`) |
| Token file | one trimmed line | `src/frame/serve.ts:512` (`readFileSync`) |
| Bundle files `<outDir>/frame/` | HTML, JS, CSS | `src/frame/serve.ts:317` (`readFileOrNull`) |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| `GET /frame.json` | `Frame` (`FrameSchema` in `packages/contracts/src/frame.ts`, #3322; `home` holds the health, pace, backlog and needs-you summaries, with up to three needs-you titles; `board` holds the picker home's cards for the page to paint, computed by `boardOf` in `src/frame/board.ts` with the functions in `src/core/env-board.ts`, `needs-board.ts` and `runway-view.ts`, and (#5091) the `headline` strip numbers and `moving` rows from `fleetView`, `capacityView`, `movingRows` and `qualityView` in `src/page/v2/model.ts`, null until `/api/env` answers; reqts/frame-summary-screen.md), `Cache-Control: no-store`, 401 without the kiosk credential, 503 before the first good poll | `src/frame/serve.ts:281-285` |
| Dashboard assets | `index.html`, hashed JS, CSS | `src/frame/serve.ts:288` |
| `POST /api/limits:autostart` `{ scope, paused }` (and `machine` for any machine but the frame's own, #3325) to the hub (kiosk Pause, Resume) | JSON; the answer is forwarded as text with its status | `src/frame/serve.ts:267` |
| 401 JSON on every route but `/probe` without the kiosk credential (#3322); 403, 400 and 502 JSON for `/autostart` | `{ error }` inline literals | `src/frame/serve.ts:256-277` |
| `POST /api/machines/{id}:probe` to the hub (kiosk Check health, #3325); 404 for every other POST path | the hub's JSON; text | `src/frame/serve.ts:302` |
| 405 for every other method | text | `src/frame/serve.ts:307` |
| Console lines on outage and recovery | text | `src/frame/serve.ts:182,185` |
| Hub-side `FrameSupply` for `GET /api/frame/{id}` | `src/frame/supply.ts:7` | `FrameService.get` `packages/hub/src/frame-service.ts:108` (calls `buildSupply` at `packages/hub/src/frame-service.ts:124`) |
| Bundle on disk at build time | `buildFrameBundle` copies files | `src/frame/build-bundle.ts:4`, called from `tsup.config.ts:5` |

## Formats

| Type | Defined | Runtime check at the boundary |
|---|---|---|
| `Frame`, `FrameEnvironment`, `FrameIncident`, `FramePace`-in-frame | `src/frame/build-frame.ts:46`; the browser imports it as a type | `isFrame` (`src/frame/page/page.ts:38`) checks `environments`, `incidents`, `asOf` only |
| `FrameSources` | `src/frame/build-frame.ts:60` | Top-level guards in `serve.ts:56-81`; `row.state`, `row.closes`, `row.blockedBy` are read unchecked |
| `FramePace` | `src/frame/pace.ts:2` | none (computed in-process) |
| `FrameSupply` | `src/frame/supply.ts:7` (hub) | `isSupplyBody` checks `queue`, `closesPerHour`, `autostartFull`, `startsToday` |
| `FrameTokens` | `src/tokens/outlook.ts` | `isTokensBody` checks `accounts`, `sevenDayWarning`, `burnPctPerH`, `tokensLastTo` |
| `FrameProblem` | `src/frame/problems.ts:7` | none |
| `Band` (page) | `src/frame/page/status.ts:11` | none |
| Machine activity | inline in `src/frame/build-frame.ts:78`; also `src/page/components/activity-strip.tsx:5` and `src/activity/sample.ts:43` | Three shapes; frame guard checks `machines` only | (deleted in the v2 cutover)
| `FrameState` | `src/frame/build-frame.ts:13`; `problems.ts` compares it as a string (`ThreadProblemInput.state: string`, `:23`) | none |

No zod or other schema library appears in `src/frame/` (`rg "zod" src/frame` finds nothing).

## Depends on, used by

- Imports from (`rg "from '\.\./" src/frame`): `src/core/model.ts` (`build-frame.ts`, `supply.ts`), `src/core/page-rows-types.ts` (types), `src/t3/environments.ts`, `src/tokens/outlook.ts`, `src/config/config.ts`, `src/ports/index.ts`, `src/util/errors.ts`, `src/launch/autostart.ts` and `src/launch/start-queue.ts` (`supply.ts`, server logic). The browser files import only `src/frame/build-frame.ts` as a type.
- Imported by (`rg -l "from '.*frame/" src packages/*/src`): `packages/hub/src/frame-service.ts` (`supply.ts`), `src/cli/commands.ts` (`serve.ts`, `probe.ts`, dynamic), `tsup.config.ts` (`build-bundle.ts`). `src/frame/page/` does not import `src/page/`.

## Documented

| Doc | Matches the code? |
|---|---|
| `reqts/frame-dashboard-v2.md:21,88` (Pause, Resume and Pause all buttons on the frame) | Ahead of the code. `rg -n autostart src/frame/page` finds no match, so no browser file posts to `/autostart`; the route at `serve.ts:207` has no in-repo caller. |
| `reqts/agent-health-frame-dashboard.md` (137 lines) | The comment at `src/frame/build-frame.ts:2` says this spec is "on branch t3/agent-health-frame-dashboard, not on develop". The file is in `reqts/` on this branch, so the comment has drifted. |
| `reqts/frame-dashboard-v2.md` Supply row (line 32) | `supply.ts`, `/api/frame/supply` and `/api/frame/tokens` implement it. |
| `src/frame/serve.ts:1-5` header ("a client request reads the cache and never reaches the hub") | Holds: `GET /frame.json` reads `deps.latest()` (`:413`). The one write is `POST /autostart`. |

## Clarity

Grade 4 of 5. The browser code is small, the types are shared through one `Frame` interface, the server has no test-mode branches (`rg "NODE_ENV|process\.env|VITEST" src/frame` finds nothing), and each file carries a header naming its story. Four problems lower the grade.

1. The directory mixes three runtimes. `supply.ts` imports hub-side logic (`src/launch/autostart.ts`, `start-queue.ts`) and runs in the hub, while its siblings run in another process (`serve.ts:1-5`).
2. The frame process re-derives row state. `frameStateOf` and `workStateOf` map `row.state.work.kind` to six states (`build-frame.ts:105-127`). `problemsOf` tests `facts.why.includes('checks')` (`problems.ts:41`) and compares `ThreadProblemInput.state` as a string (`problems.ts:23,51`). `environmentIdOf` parses a host name with a regex (`build-frame.ts:94-96`).
3. The browser decides status and tone. `statusOf` (`status.ts:51-94`) picks the word, tone and shape from thresholds `BRIDGE_STALE_MS`, `POLL_STALE_MS`, `RUNWAY_SHORT_H` (`status.ts:23-26`); `view.ts:175,181,192,214,233` repeats cut-offs (6 h, 3 h, 40 %, 15 %). See [client-api-usage.md](../client-api-usage.md) F1-F5.
4. Shallow guards. `isRowsBody` checks 4 fields and `buildFrame` then indexes `row.state.work.kind`, `row.closes[0]` and `row.blockedBy.length` (`build-frame.ts:123-127`, `problems.ts:36-45`) without a check.

The browser files use `var` and ES5 style on purpose (Chrome 44 target, `probe.ts:1-4`). `src/frame/serve.ts` is 319 lines and holds the poller, the HTTP app, the CLI parser and the token check; no frame file passes 333 lines (`view.ts`).

## Tests

At the HTTP boundary:

- `tests/integration/frame-serve.test.ts` runs `createFrameApp`, `createFramePoller` and `frameMain` against a fake hub on a real port.
- `tests/integration/hub/frame-endpoints.test.ts` calls the hub's `/api/frame/*` routes. `tests/integration/frame-supply.test.ts` (deleted in #2368) called the bridge's routes.
- `tests/integration/frame-bundle.test.ts` builds the bundle; `frame-probe.test.ts` runs the ES5 probe through esbuild `--target=chrome44`.

At the unit boundary: `tests/unit/frame-build.test.ts`, `frame-pace.test.ts`, `frame-problems.test.ts`, `frame-supply.test.ts` call pure functions with fixtures from `tests/helpers/frame-fixture.ts`; `frame-page.test.tsx` and `frame-probe-page.test.tsx` render the browser code.

Call-count assertions: `tests/unit/frame-page.test.tsx` has 9 matching lines for `toHaveBeenCalled|vi.fn|spyOn`. No file stands out as a prune candidate. No test sends the real `GET /api/rows` body of a running hub through `isRowsBody` and `buildFrame` together, so the shallow guard has no test against a full row.

## Lean-down

Method: exports from `rg -n -o "^export (async )?(interface|type|function|const|class) \w+" src/frame`, then `rg -l -w <name> src tests` minus the declaring file. 39 exports; 9 have no importer outside their own file (8 below; `buildFrameBundle` is imported by `tsup.config.ts:5`, outside `src/` and `tests/`, so it stays).

| Export | File | Importers | Action |
|---|---|---|---|
| `SupplyInput` | `src/frame/supply.ts:49` | none | drop `export` |
| `ProblemRow` | `src/frame/problems.ts:27` | none | drop `export` |
| `runwayOf`, `startsTodayOf` | `src/frame/supply.ts` | 1 test file each | keep if the test is the only check; else fold into `buildSupply` |
| `createFramePoller`, `createFrameApp`, `startFrameServer` | `src/frame/serve.ts` | tests only (`frameMain` calls them in the same file) | test seams; keep |
| `startProbeServer` | `src/frame/probe.ts` | 1 test file | test seam; keep |

Other candidates:

| Candidate | Evidence |
|---|---|
| `POST /autostart` route and token check (`serve.ts:207-229`, 23 lines) | No in-repo caller; `reqts/frame-dashboard-v2.md:88` specifies the buttons that would call it. Keep if the buttons are due; otherwise delete. |
| `frameStateOf`, `workStateOf` (`build-frame.ts:105-127`) | Replaceable by a server `presentation.stateCode` (client-api-usage.md F1). |
| `statusOf` thresholds (`status.ts:23-94`) | Replaceable by a server `frame.status` field (F4). |

## Questions for James

1. Should the pause and resume buttons from `reqts/frame-dashboard-v2.md:88` ship, or should `POST /autostart` come out until they do?
2. Should the frame process stop reading `/api/rows` and read one server-built `GET /api/frame` body instead, so the frame holds no row logic (F1-F3)?
3. Should the kiosk token live in the hub's config instead of `~/.config/docketship/frame-token` (`serve.ts:31,374`)?
4. Should `supply.ts` move out of `src/frame/` into `packages/hub/src/` or `src/launch/`, since it runs in the hub?
