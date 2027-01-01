# model-select: picks the model, provider instance and reasoning level for an autostarted thread and for each follow-up message

Paths: `src/model-select/`, `src/launch/follow-up-model.ts`
Size: 958 source lines in 12 files (736 in `src/model-select/`, 222 in `src/launch/follow-up-model.ts`); tests 15 unit files, 3 integration files, 0 contract files (counted by import of these paths).

## Inputs

| Input | Format | Entry point |
|---|---|---|
| Pick request for a story or PR (repo, number, title, optional fixed `tier`, optional `rerun`) | `SelectInput` `src/model-select/select.ts:52` | `selectModel` `src/model-select/select.ts:63` |
| `claude-swap list` stdout (per-account `5h:` and `7d:` percents, ANSI colour codes) | free text, parsed by regex in `parseSwapList` `src/model-select/lane.ts:16` into `Account` `src/model-select/types.ts:32` | `SelectDeps.runSwap` `src/model-select/select.ts:28`, real runner `realSwapList` `:216` |
| Issue title and body | `{ title, body }` via `SelectDeps.issueText` `:20` | `tierFromTriage` `src/model-select/tier.ts:4` (regex on a `Triage:` line) |
| TypeSafe Jev answer (tier) | JSON from `POST https://api.typesafe.ai/v1/systemone` | `tierFromJev` `src/model-select/tier.ts:39` |
| OpenRouter key credit (`GET /api/v1/key`) and model price | zod-parsed `OpenRouterKey` `src/model-select/quota.ts:52` | `readOpenRouterKey` `src/model-select/openrouter-key.ts:37` |
| Quota-error events (which lane a quota error blocked) | `LaneEvent` `src/model-select/quota.ts:17` | `blockedLanes` `src/model-select/quota.ts:36` |
| Settings-page override (threshold, table cells, account map) | `ModelSelectConfig` `src/model-select/types.ts:27`, validated by `ModelSelectSchema` in `src/config/config.ts` | pref `settings:model-select` (`MODEL_SELECT_KEY` `src/model-select/store.ts:2`), written and read by the hub (`packages/hub/src/settings-card-services.ts`) |
| Env file `~/.config/docketship/env` (`TYPESAFE_API_KEY`, OpenRouter key) | `KEY=value` lines | `envFromFile` `src/model-select/env-file.ts:16` |
| Follow-up thread id (`dk.` prefix) | string | `createFollowUpModel` `src/launch/follow-up-model.ts:120` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| Selection (tier, tier source `jev` or `rule`, lane, percents, model selection, notes, optional OpenRouter credit) | `Selection` `src/model-select/types.ts:62`; never throws (`src/model-select/select.ts:43` comment) | `selectModel` return |
| One log line per pick | text `model-select <id>: tier=... lane=...` | `selectionLine` `src/model-select/select.ts:209` |
| Follow-up pick with `sent()` callback, plus fallback picks | `FollowUpPick` `src/launch/follow-up-model.ts:24` | `FollowUpModel` `src/launch/follow-up-model.ts:15` |
| Dispatch with retry on a disabled instance | `dispatchMessage` call, `DispatchMessageInput` `src/t3/rpc.ts` | `dispatchWithFollowUp` `src/launch/follow-up-model.ts:42` |
| Table-cell problem string for the Settings page | `string \| null` | `cellProblem` `src/model-select/cell-problem.ts:10` |
| HTTP: `GET /api/limits/model-select`, `POST /api/limits/model-select:save`, `POST /api/limits/model-select:reset` | JSON | `ModelSelectService` `packages/hub/src/settings-card-services.ts:208` (methods find, save, reset), routes in `packages/hub/openapi.yaml:7919,7903,8131` |

## Formats

| Type | Defined | Runtime check |
|---|---|---|
| `Tier` (`menial`, `daily`, `deep`), `Lane` (`claude`, `openrouter`) | `src/model-select/types.ts:1-5` | const arrays; Jev answer checked against `TIERS` in `tierFromJev` |
| `SelectedModel`, `ModelTable` | `src/model-select/types.ts:7,13` | `ModelSelectSchema` in `src/config/config.ts` on the stored override only; `DEFAULT_TABLE` is trusted |
| `ModelSelectConfig` | `src/model-select/types.ts:27` | zod `ModelSelectSchema` in `packages/hub/src/settings-card-services.ts:99` and `serve.ts:419` |
| `Account` (parsed from CLI text) | `src/model-select/types.ts:32` | none; regex over prose |
| `OpenRouterKey` | `src/model-select/quota.ts:52` | zod in `readOpenRouterKey` |
| `ModelRef` | `src/launch/follow-up-model.ts:30` | `validateModelSelection` from `src/config/config.ts` at use |

Two shapes overlap: `ModelRef` (`src/launch/follow-up-model.ts:30`) and `Selection['modelSelection']` (`src/model-select/types.ts:62`) both hold instance id, model and options. Two env-file parsers exist: `src/config/env-file.ts:17` (`readEnvFile`) and `src/model-select/env-file.ts:4` (`parseEnvFile`); only the second accepts an `export ` prefix.

## Depends on, used by

- Imports from: `ports` (`ports().env.run`), `config`, `core` (`quota-error`, `work`), `json-file`, `prefs-store`, `t3` (`client`, `provider-fallback`, `rpc`), `util`.
- Imported by (`rg -l` over `src` and `packages/*/src`): `packages/hub/src` (`app`, `automation-launch`, `launch-model`, `row-launch-verbs`, `serve-live`, `serve`, `settings-card-services`, `settings-services`, `setup-services`), `launch` (`model-pick`, `quota`), `page` (`hub-setup-page`, `hub-setup-types`, `settings-model-select-card`, `settings-types`), `t3` (`provider-fallback`), `follow-up-model`, `provider-profile`, `start`, `theme-setup`, `tokens/sampler`.

## Documented

| Doc | Matches code? |
|---|---|
| `reqts/auto-model-select.md` (57 lines) | Line 13 names the env file `~/.config/t3-work-picker/env`; code and the comment at `src/model-select/env-file.ts:3` name `~/.config/docketship/env`. Line 46 records the threshold 70 as "a guess pending James"; `DEFAULT_THRESHOLD = 70` at `src/model-select/table.ts:25`. The table values (Sonnet 5.5 for both daily rows, Opus 5.5 for deep) live only in code at `src/model-select/table.ts:18-23`. |
| `reqts/start-model-from-policy.md` | Covers the policy path in `src/config/model-policy.ts`, not this module (see `policy.md`). |
| `reqts/thread-limits.md`, `reqts/story-budget.md` | Neighbours of the quota lane; no cross-link to `blockedLanes`. |
| Code comment at `src/model-select/table.ts:3-5` | Holds overflow-lane budget reasoning ($25 per week) that appears in no `reqts/` file. |

## Clarity

Grade 3.

- `src/model-select/lane.ts:16-48` parses `claude-swap list` prose with regex and ANSI stripping (`:3-4`); a format change in that binary breaks lane choice silently into a note.
- `src/model-select/select.ts:44-165` is one 120-line function that reads the issue, calls Jev, reads quota, reads OpenRouter credit and price, and builds the Selection.
- `src/model-select/quota.ts` mixes lane blocking (`blockedLanes`), the OpenRouter key shape and a USD constant (`OUTPUT_USD_PER_MTOK = 3`, `:59`) with a re-export of `quotaOf` from `core` (`:3`).
- `src/model-select/tier.ts:4-6` reads the tier from a `Triage:` line by regex, which couples model choice to a story-body convention that `src/templates/_triage.md` and `_work-rules.md` write.
- `src/launch/follow-up-model.ts` is 222 lines holding three jobs: the follow-up pick, the fallback list, and the dispatch retry (`dispatchWithFollowUp` `:42`). It lives in `src/` root, not in `model-select/`, and imports `model-select/index` and `model-select/table`.
- `src/model-select/index.ts:1-6` re-exports 9 names and everything in `quota.ts`; callers also import deep paths (`src/launch/follow-up-model.ts:4` imports `model-select/table.js`).
- One quota source has two names: `src/model-select/select.ts:186` runs `claude-swap list`, and the sampler at `src/tokens/sampler.ts:1` runs `cswap list` for the same data. Two readers parse the same CLI output.

## Tests

| Test | Boundary or internal |
|---|---|
| `tests/integration/hub/row-launch-model.test.ts` (15 cases), `tests/integration/hub/hub-settings-cards.test.ts` (33), `tests/integration/follow-up-model-chain.test.ts` (11) | Boundary: the hub's launch verbs and its Settings card routes. Keep. `tests/integration/auto-model-select.test.ts` (deleted in #2477) held the bridge start path. |
| `tests/unit/model-select.test.ts` (39 cases, 2 call-count asserts) | Function boundary of `selectModel` with fakes. Keep. |
| `tests/unit/follow-up-model.test.ts` (25 cases, 34 call-count asserts) | Internal: pins `sent()` and `recordSentModel` call counts; overlaps with `follow-up-model-chain.test.ts`. Prune candidate for the call-count cases. |
| `tests/unit/model-select-default-table.test.ts` (27 lines) and `model-select-default-menial.test.ts` (28 lines) | Catalog check of `DEFAULT_TABLE` against a fixture cache. The two files test one table; merge. |
| `tests/unit/openrouter-key.test.ts` (22 lines, 4 cases) and `openrouter-credit.test.ts` (119) | Two files for one feature; merge. |
| `tests/unit/model-select-quota.test.ts` (23 cases), `model-select-env-file.test.ts` (5), `model-table-run.test.ts` (8) | Pure-function tests. Keep. |

## Lean-down

| Candidate | Evidence |
|---|---|
| `LaneChoice`, `LaneContext`, `AccountLaneChoice`, `SelectInput`, `JevDeps`, `FollowUpModelDeps` exports | 0 references outside own file in `src` and `tests` (checked with a per-name `rg -lw`). Drop `export`. |
| `readOpenRouterKey`, `openRouterApiKey` exports | 0 `src` references outside `openrouter-key.ts`; 1 test file each. Keep if the tests stay. |
| `src/model-select/env-file.ts` `parseEnvFile` | Duplicates `src/config/env-file.ts:17`. Callers of `envFromFile` are `select.ts` and `openrouter-key.ts`; merging needs a decision on the `export ` prefix. |
| `src/model-select/index.ts` | Barrel with deep-path bypasses; no deletion yet. |

## Questions for James

- Should `src/launch/follow-up-model.ts` move into `src/model-select/`?
- Should lane choice read the `tokens/` sampler (`cswap list`) in place of its own `claude-swap list` call?
- Should the overflow-lane budget comment at `src/model-select/table.ts:3` move to a `reqts/` file?
