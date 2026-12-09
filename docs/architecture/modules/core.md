# core: the pure functions that turn GitHub, T3, ledger and policy snapshots into rows, due actions and guards

Paths: `src/core/`
Size: 4152 source lines in 23 files; tests 18 unit files in `tests/unit/core/`. Counting every test that imports `src/core`: 76 unit files, 56 integration files, 0 contract files.

## Inputs

| Input | Format | Entry point |
|---|---|---|
| The four snapshots plus optional budgets | `Sources` (`src/core/model.ts:509`) | `deriveRows` (`src/core/derive.ts:217`), `deriveRowsSteps` (`src/core/derive.ts:228`) |
| The clock | `now: Date` argument; no function reads a clock itself | every exported function that takes `now` |
| Row cache from the previous call | `RowCache` (`src/core/derive.ts:76`) | `deriveRows(..., cache?)` |
| Input the automation tick reads to decide due actions | `DueInput` (`src/core/automation.ts:100`) | `due` (`src/core/automation.ts:1107`), `explainDue` (`src/core/automation.ts:1052`) |
| Threads with no row subject | `T3Snapshot`, `LedgerSnapshot`, `GithubSnapshot` slices | `handActions` (`src/core/hand-actions.ts:24`) |
| Story turn counts and provider profiles | `GuardInput` (`src/core/provider-guard.ts:21`) | `guardActions` (`src/core/provider-guard.ts:102`), `guardTargets` (`:83`) |
| Wake records and PR progress | `WakeRepeatInput` (`src/core/wake-gate.ts:63`) | `pickWakeRepeats` (`src/core/wake-gate.ts:73`) |
| HTTP body of `POST /api/action` | `ActionBodySchema` (zod, `src/core/action-request.ts:48`) | `parseActionRequest` (`src/core/action-request.ts:79`) |
| Who is looking | `Viewer` (`src/core/addressee.ts:6`) | `forViewer` (`src/core/addressee.ts:78`) |
| Dependency status writes | `Health.set(id, status, reason)` (`src/core/health.ts:18`) | `createHealth` (`src/core/health.ts:30`) |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| Rows and the next clock-only change | `DerivedRows` = `{ rows: Row[]; nextChangeAt: string \| null }` (`src/core/derive.ts:62`) | `deriveRows` (`src/core/derive.ts:217`) |
| One row | `Row` (`src/core/model.ts:797`): `state: RowState`, `presentation: Presentation`, `annotations: PresentAnnotations` | `deriveRowsSteps` (`src/core/derive.ts:227`) |
| Section, label and action list per state | `Presentation` (`src/core/model.ts:673`) from data tables `WORK_TABLE` (`src/core/present.ts:52`) and `FACTS_TABLE` (`src/core/present.ts:252`) | `present` (`src/core/present.ts:599`) |
| Due automation actions | `AutomationAction[]` (`src/core/model.ts:830`) | `due` (`src/core/automation.ts:1107`) |
| Hand-thread settles, with the held list | `{ actions, next, held }` | `handActions` (`src/core/hand-actions.ts:24`) |
| Guard actions for providers with no Stop hook | `AutomationAction[]` | `guardActions` (`src/core/provider-guard.ts:102`) |
| Validated action request | `ParsedAction` = `{ ok: true; request: ActionBody } \| { ok: false; error: string }` (`src/core/action-request.ts:71`) | `parseActionRequest` |
| Filing labels for a filed issue | `string[]` from `FilingInput` (`src/core/filing-labels.ts:5`) | `filingLabels` (`src/core/filing-labels.ts:12`) |
| Registry of dependency health | `Health` (`src/core/health.ts:18`) | `createHealth` |

## Formats

| Type | Defined at | Runtime schema |
|---|---|---|
| `ThreadFacts` | `src/core/model.ts:991` | zod `ThreadFactsSchema` (`src/core/model.ts:935`), applied by `decodeThreadFacts` in `src/t3/thread-facts-decode.ts` |
| `LaunchRecord`, `AutomationRecord`, `SnoozeRecord` | `src/core/model.ts:1028,1058,1067` | zod (`:991`, `:1028`, `:1059`); `LaunchRecordSchema` applied at `packages/agent/src/source/ledger.ts:30` |
| `ActionBody` | `src/core/action-request.ts:65` | zod `ActionBodySchema` (`:48`) |
| `IssueFacts`, `PrSnapshot`, `EnvSnapshot`, `GithubSnapshot`, `T3Snapshot`, `LedgerSnapshot`, `PolicySnapshot`, `Sources` | `src/core/model.ts:54,124,160,168,229,294,325,372` | None. Producers build them from typed code. |
| `Facts` (`Disposition`, `PrFacts`, `EnvFacts`), `Work`, `Ending`, `RowState`, `Presentation`, `Row` | `src/core/model.ts:460,481,462,500,530,561` | None. Discriminated unions checked by `tsc`. |
| `Marker` | `src/core/model.ts:41` | None here. `parseIssueMarker` (`src/producer/common/issue-marker.ts:71`) checks the JSON. |
| `RepoPolicy` | `src/core/model.ts:393` | None here. `createPolicySource` (`packages/hub/src/github-read/policy-source.ts:133`) builds it from registry fields. |

Types defined twice: `PrRef` (`src/core/model.ts:26`) has a second spelling as the inline `{ repo: string; number: number }` argument of `readPrChecks` (`packages/hub/src/github-read/pr-state.ts:55`). Separately, `Lane` is a different type in `src/producer/issue-graph/schema.ts:10` (issue lanes) and in `src/model-select/types.ts:5` (provider lanes); `src/core/quota-error.ts:5` uses the second as an inline literal union.

## Depends on, used by

- Imports from outside `src/core`: `packages/core/src` (`deferredEnd`, `isCalendarDate`, the story state tables), `@docketship/contracts` (`Frame`), and `src/ports`, `src/util`, `src/model-select`, `src/github-app`, `src/state` types. `scripts/lint-boundaries.ts` fails a `src/core` import of `packages/hub`, `packages/agent`, `src/page`, `src/adapters`, `src/cli`, `src/frame`, `src/sandbox`, `src/onboard`, `src/hooks`, `src/producer`, `src/config/config.ts` or a Node I/O module.
- Imported by: 171 files outside `src/core`: `packages/hub/src` (72), the `src/` root files (18), `src/launch` (15), `src/page` (14), `src/producer` (9), `packages/core/src` (9), `src/t3` (7), `packages/agent/src` (7), `src/adapters` (5), and 9 other directories (from `rg -l "from '(\.\./)*(\./)?(src/)?core/[a-z-]+\.(js|ts)'" src packages/*/src`).

## Documented

| Document | Matches the code? |
|---|---|
| `reqts/row-lifecycle.md` (524 lines; cited 40 times from `src` and `packages/*/src`) | Describes `rows(t) = derive(github, t3, ledger, policy, t)`, which `src/core/derive.ts:1-2` implements. Section 5.2 launch kinds match `LAUNCH_KINDS` (`src/core/model.ts:290`). |
| `reqts/row-actions-ux.md` | Cited by `src/core/action-spec.ts:6` for the effect-to-icon rule. |
| `reqts/thread-endings.md` (70 lines) | Lines 29-33 list CHECKS, JAMES, PERSON and UNTIL, matching `src/core/work.ts:188-192`. `rg docketship_report reqts/thread-endings.md` returns 0 lines, but the typed report path exists (`packages/hub/src/github-read/github-source.ts:95-98`, `src/core/model.ts:495`). The typed path is undocumented there. |
| `reqts/story-states.md:17` | States "Every producer path calls [`storyState`]; none re-derives the mapping". `src/core/facts.ts:107-123` re-derives the mapping. Drifted. |
| `src/core/model.ts:354` | Comment says "in the shadow run, the `thread_subject` table". `src/core` reads no `thread_subject` table; the table is read in `src/producer/runtime/storage.ts` and `src/launch/ledger.ts`. |

## Clarity

Grade 3 of 5.

- `src/core/present.ts:45-276` holds section, label and action lists as data (`WORK_TABLE`, `FACTS_TABLE`). A reader finds a row's buttons by key lookup. Grade-5 behavior.
- `src/core/model.ts` (742 lines) holds the row types, the zod schemas, policy defaults (`:349`), run-status helpers (`:170-201`), and rule names (`:237`). Five concerns in one file.
- `src/core/automation.ts` (642 lines) holds the clock deadlines, the wait-reason grammar (`:51-62`), and the due decision (`:583-640`). The grammar is a text format stored in a marker reason, parsed with regexes at `:56-58`.
- Prose parsing lives in core: `src/core/work.ts:188-192,211,219` (thread ending grammar), `src/core/present.ts:494-515` (`jamesStep` matches `\bmerge\b`, `\bapprove\b`, `/^done\b/i` against free text), `src/core/hand-actions.ts:116`.
- `src/core/derive.ts:106`, `src/core/facts.ts:38` repeat the deferred-day rule (see `derivation-pipeline.md`, duplicate 1).
- Inward-pointing imports: core imports `producer/common/story-state.js` (`src/core/automation.ts:32`), `hooks/` (`src/core/provider-guard.ts:7-7`), `config.js` (`src/core/action-request.ts:4`). A "pure" directory depends on three feature directories.
- `src/core/derive.ts:137` (`fingerprintOf`) builds a string key from facts to wake a snooze. The snooze compares a stored string to a rebuilt one (`:148-153`).
- `Work` ending names carry data in strings: `ending.text` is reused by `jamesStep` as a parse input.
- No test-mode branch: 0 matches for `process.env`, `VITEST` in `src/core`.

## Tests

Boundary tests (call the exported pure function with a snapshot, assert the row): `tests/unit/core/derive.test.ts` (617 lines), `tests/unit/core/present.test.ts` (782), `tests/unit/core/facts.test.ts`, `tests/unit/core/work.test.ts`, `tests/unit/core/automation.test.ts`. These are the right level for pure code. Integration level: 79 files under `tests/` contain `/api/rows` (66 in `tests/integration`, 10 in `tests/unit`, 3 in `tests/helpers`), so the full row-to-HTTP path has coverage.

Internals:

- `tests/unit/core/present.test.ts:3,29,319` imports `WORK_TABLE` and `FACTS_TABLE` and asserts their entries, so a table edit needs a matching test edit with no behavior change.
- `tests/unit/core/single-declaration.test.ts:1` scans source files to assert each domain type is declared once in `src/core/model.ts` (docketship#1414). It pins a source-text property, and it imports `LIVE_RUN_STATUSES` and `SETTLED_RUN_STATUSES`.

Prune candidates:

| Test | Reason |
|---|---|
| `LAUNCH_OPS` assertions in `tests/unit/core/action-spec.test.ts`, `tests/unit/core/action-request.test.ts`, `tests/integration/launch-spec.test.ts` | `LAUNCH_OPS` (`src/core/action-spec.ts:100`) has 0 production callers. |
| `SECTIONS` assertions in `tests/unit/core/present.test.ts`, `tests/unit/page-rows-model.test.ts` | `SECTIONS` (`src/core/model.ts:646`) has 0 production callers. |

## Lean-down

| Candidate | Search that shows no live caller, or the blocker |
|---|---|
| `LAUNCH_OPS` (`src/core/action-spec.ts:100`) | `grep -rlw LAUNCH_OPS src` returns only its own file. Delete with its 3 test references. |
| `SECTIONS` (`src/core/model.ts:645`) | `grep -rlw SECTIONS src` returns only its own file. |
| `explainDue` export (`src/core/automation.ts:1052`) | Called by `due` at `:1108`; no other importer. Unexport. |
| `mergeVerdictOf` export (`src/core/facts.ts:327`) | Called inside `facts.ts:337`; 0 importers. Unexport. |
| `isAddressedTo`, `waitingOnLabel` exports (`src/core/addressee.ts:66,72`) | Called inside `addressee.ts:79,81`; 0 importers. Unexport. |
| `RULE_NAMES` (`src/core/model.ts:303`) | 0 importers in `src/` outside `model.ts`; 1 test file imports it. Unexport and let the test import a derived value. |
| Second copy of `hasMatchingLabel` inside `jamesStep` (`src/core/present.ts:494-515`) | Call `hasMatchingLabel` (`src/core/facts.ts:110`) after exporting it. |
| `jamesStep` prose parsing (`src/core/present.ts:494-515`) | Called by `packages/hub/src/row-github-verbs.ts:184` and `packages/hub/src/row-launch-verbs.ts:845`; removing the prose parse waits on the typed `docketship_report` rollout. |

## Questions for James

- Does `src/core` stay free of imports from `src/hooks`, `src/config/config.ts` and `src/producer`, so the five outward imports move out?
- Does the `docketship_report` typed path replace the `WAITING ON` prose grammar at `src/core/work.ts:188-192`, and if so, on what date does the prose fallback go?
- Does `jamesStep` (`src/core/present.ts:494`) keep parsing free text to offer Approve or Merge buttons?
