# limits-budget: caps running threads and autostarts per machine and per story, and samples account token headroom and host load

Paths: `src/limits/`, `src/budget/`, `src/tokens/`
Size: 800 source lines in 9 files (limits 260, budget 295, tokens 245); tests 12 unit files, 7 integration files, 0 contract files (counted by import of these paths).

## Inputs

| Input | Format | Entry point |
|---|---|---|
| Settings page limits (machine and total thread cap, autostarts per hour, pause time, `peerUrl`) | `ThreadLimits` `src/limits/store.ts:45` from `ThreadLimitsSchema` `:40`; prefs `settings:thread-limits` and `settings:thread-limits:<host>` | `limitsFromPrefs` `src/limits/store.ts:58` |
| Story spend events (launch, turn, grant, park, one change log per story) | zod entries in a `StateStore` log `story-budget:story:<owner/repo>#<n>` | `createStoryBudget` `src/budget/story-budget.ts:239` |
| Stop hook turn report (`POST /api/limits/budget:turn`, body `{ story }`) | `TurnAnswerSchema` `src/budget/story-budget.ts:349` on the reply | `hubTurnRecorder` `src/budget/story-budget.ts:359` (caller `src/hooks/goal-stop-cap.ts`), route `packages/hub/openapi.yaml` (`/api/limits/budget:turn`) |
| `cswap list` stdout | free text, ANSI stripped, regex per account line | `parseCswapList` `src/tokens/cswap-parse.ts:54` |
| Token samples kept in the state store | `TokenSample` `src/tokens/outlook.ts:4` | `readTokenSample` `src/tokens/sample.ts:9` (agent `packages/agent/src/samplers.ts`) |
| Host load and core count | `LoadReading` `src/limits/load-gate.ts:4`; the agent reads `os.loadavg()` (`packages/agent/src/cli-main.ts:36`) | `loadHoldOf` `src/limits/load-gate.ts:25` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| Effective limits (machine cap, total cap, hourly rates, pause time) | `EffectiveLimits` `src/limits/effective.ts:6` | `effectiveLimits` `src/limits/effective.ts:40` |
| Thread cap now and autostart slots left | `number`, `number \| null` | `localThreadCap` `:41`, `autostartBudget` `:49` |
| Budget verdict (limit, spent, budget) and a park (`## Parked` question, GitHub comment, `needs-decision` label) | `BudgetHit` `src/budget/story-budget.ts:17`; gh calls through `issueParker` `:178` | `StoryBudget.check` and `recordTurn` `:220-232` |
| Frame token outlook (accounts, burn per hour, time left, 7-day warning) | `FrameTokens` `src/tokens/outlook.ts:11`; 503 until a `cswap` sample exists | `tokenOutlook` `src/tokens/outlook.ts:40`, route `GET /api/frame/tokens` (`packages/hub/src/frame-service.ts:87`) |
| HTTP `GET /api/limits`, `POST /api/limits:save`, `POST /api/limits:reset`, `POST /api/limits:autostart`, `GET /api/limits/{id}` (usage), `POST /api/limits/budget:turn` | JSON | `packages/hub/openapi.yaml:7193,7203,7445,7611,7499,1120`, served by `packages/hub/src/settings-card-services.ts:95` and `packages/hub/src/budget-service.ts` |

## Formats

| Type | Defined | Runtime check |
|---|---|---|
| `ThreadLimits` | `src/limits/store.ts:45` | zod on read and on `PUT` |
| `StoryBudgetLimits` (8 launches, 50 turns, 72 hours) | `src/budget/story-budget.ts:5`, default `:13` | none; limits come from code |
| `TurnVerdict` | `src/budget/story-budget.ts:350` | zod |
| `ParsedAccount` | `src/tokens/cswap-parse.ts:17` | none; regex over prose |
| `Account` (the other `cswap` parse) | `src/model-select/types.ts:32` | none; a second parser of the same command (`src/model-select/lane.ts:16`) |

## Depends on, used by

- Imports from: `ports`, `core` (`health`), `state` (`state-store`), `launch/start-queue` (`DEFAULT_MAX_THREADS`), `json-file`, `prefs-store`, `util`.
- Imported by (`rg -l "/<dir>/" src packages`): limits: `packages/hub/src` (`serve`, `settings-card-services`, `settings-services`, `setup-services`, `frame-service`, `row-launch-verbs`, `automation-launch`, `automation-launch-rules`, `ledger-sync`), `src/launch/autostart-pick.ts`, `src/page` (`settings-types`, `settings-limits-card`). Budget: `packages/hub/src` (13 files, among them `budget-service`, `automation-message`, `row-launch-verbs`, `serve`, `ledger-sync`, `automation/runtime`, `automation/perform`), `src/page` (4 files), `src/hooks/goal-stop-cap.ts`. Tokens: `packages/hub/src` (`frame-samples`, `frame-service`), `packages/agent/src` (`samplers`, `sampling-live`), `src/frame` (`serve`, `build-frame`).
- `src/limits/effective.ts:1` imports `DEFAULT_MAX_THREADS` from `src/launch/start-queue.ts`; `rg "limits/" src/launch` finds no import back.

## Documented

| Doc | Matches code? |
|---|---|
| `reqts/thread-limits.md` | Line 5 cites `src/app.ts` and `src/server.ts` (deleted in #2368); the cap logic now sits in `packages/hub/src/serve.ts` (`startCapFor`, `storedThreadCap`) and `packages/hub/src/automation-launch.ts`. |
| `reqts/story-budget.md` | Matches `src/budget/story-budget.ts` (limits 8, 50, 72 recorded in code at `:13`; doc line 20 gives the rate 20, which matches `src/limits/effective.ts:16`). |
| `reqts/agent-health-frame-dashboard.md`, `reqts/frame-dashboard-v2.md` | Describe the token outlook; `src/tokens/` is not named in module docs. |
| `src/load-sampler.ts` (deleted in #2368) | The file wrote one `load:` stderr line per minute; the hub's launch gate reads load from the agent's report instead (`src/limits/load-gate.ts`). |

## Clarity

Grade 4.

- `src/limits/effective.ts:29-39` encodes four fallback rules in one expression per field (`stored ?? config ?? default`, `smaller` of two optionals, `peerState` switch); the doc comment at `:23-28` carries the rules.
- `src/limits/store.ts:47-64` keeps `machine` under a per-host pref key and `total` under a shared key, so `limitsFromPrefs` reads one object from two places.
- `src/budget/story-budget.ts` holds three jobs: the log-replay spend (`:145-198`), the GitHub parker (`:109`) and the Stop hook HTTP client (`:213`).
- `src/tokens/cswap-parse.ts:4` and `src/model-select/lane.ts:3` each define the same ANSI regex and parse the same command.

## Tests

| Test | Boundary or internal |
|---|---|
| `tests/integration/hub/row-launch-limits.test.ts` (5 cases) | HTTP boundary. Keep. |
| `tests/integration/hub/budget-turn.test.ts` (6 cases), `tests/integration/hub/frame-endpoints.test.ts` (13 cases, among them `GET /api/frame/tokens`) | HTTP boundary. Keep. |
| `tests/unit/thread-limits-effective.test.ts` (15 cases) | Pure function. Keep. |
| `tests/unit/thread-limits-store.test.ts` (11 cases, 3 call-count asserts) | File and prefs boundary. Keep. |
| `tests/unit/cswap-parse.test.ts` (4), `tests/unit/token-outlook.test.ts` (9) | Pure functions. Keep. |

## Lean-down

| Candidate | Evidence |
|---|---|
| `EffectiveLimits`, `BudgetHit`, `StoryBudgetDeps` exports | 0 references outside own file in `src` and `tests`. Drop `export`. |
| `DEFAULT_MACHINE_AUTOSTARTS_PER_HOUR`, `StoryBudgetLimits` exports | 0 `src` references outside own file; 1 test file each. |
| Second `cswap list` parser (`src/model-select/lane.ts:16` or `src/tokens/cswap-parse.ts:54`) | Both read the same command; merging removes about 50 lines. Blocker: the two keep different fields (`Account` has `sevenDayPercent`, `sessionPercent`, `sentinel`; `ParsedAccount` drops the email). |

## Questions for James

- Should the two `cswap list` parsers become one in `src/tokens/`?
