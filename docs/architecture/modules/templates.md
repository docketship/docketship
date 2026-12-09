# templates: renders the markdown brief each started thread reads first, from packaged files, a personal copy, or a repo copy

Paths: `src/templates/` (37 `.md` files, `briefs.ts`), `src/templates/templates.ts`, `src/templates/template-source.ts`; closely tied: `src/templates/brief-lines.ts`, `src/templates/context-bundle.ts`, `src/templates/template-ops.ts`, `src/t3/wake.ts`, `src/t3/ending.ts`
Size: 590 TypeScript lines in 3 files (`templates.ts` 284, `briefs.ts` 224, `template-source.ts` 82) plus 6,323 words in 37 markdown files; tied files add 457 lines (`context-bundle.ts` 303, `brief-lines.ts` 91, `wake.ts` 49, `ending.ts` 14; `template-routes.ts` not counted); files importing the module: 13 unit, 4 integration, 0 contract (`rg -l "src/templates(/|\.js)|src/template-source"`). Brief goldens: 19 files in `tests/fixtures/brief/golden/`.

## Inputs

| Input | Format | Entry point |
|---|---|---|
| A row to brief (story, epic, PR, env, error) | `ActionTarget` (`packages/hub/src/rows/action-target.ts`) | `firstMessage` `src/templates/briefs.ts:73`, `answerMessage` `src/templates/briefs.ts:106`, `reviewMessage` `src/templates/briefs.ts:150`, `unblockMessage` `src/templates/briefs.ts:178`, `verifyMessage` `src/templates/briefs.ts:193`, `defineMessage` `src/templates/briefs.ts:206`, `reproMessage` `src/templates/briefs.ts:239`, `approveMessage` `src/templates/briefs.ts:251`, `cleanupMessage` `src/templates/briefs.ts:267` |
| Override layers | `TemplateOverride { text, source: 'personal' \| 'repo', strict? }` `src/templates/templates.ts:189` | `renderAction` `src/templates/templates.ts:257` |
| Personal copy `<configDir>/templates/<action>.md` | markdown text | `readPersonal` `src/templates/template-source.ts:26` |
| Repo copy `.github/docketship/templates/<action>.md` through `gh api` | markdown text; HTTP head parsed by `parseHttpHead` | `readRepo` `src/templates/template-source.ts:41` |
| Packaged files | `src/templates/*.md`, snapshotted at load | `snapshotTemplates` `src/templates/templates.ts:22`, `DEFAULT_TEMPLATE_DIR` `src/templates/templates.ts:15` |
| Env overrides for helper commands | `DOCKETSHIP_ISSUE_STATUS`, `_EPIC_VERIFY`, `_VERIFY_LIVE`, `_BODY_TEMPLATE`, `_BRIEF`, `_STORY_FILE`, `_STORY_RELATED`, `_RAPTOR`, `_GH_GET`, `_GH_TOKEN_COMMAND`, `_SANDBOX_UP`, plus the policy command | `src/templates/templates.ts:43-111` |
| Provider capabilities | `ProviderProfile` `src/core/provider-profile.ts:9` | `capabilityVars` `src/templates/templates.ts:297` |
| Trigger rules a brief points to (docketship#4271) | `src/templates/rules/<name>.md`, read at call time and printed by `docketship rule <file>` | `renderRule` `src/templates/templates.ts:398`; `reqts/brief-rules-files.md` |
| Thread history and policy line | `History`, `RepoPolicyLine` `src/templates/context-bundle.ts:21,218` | `renderBundle` `src/templates/context-bundle.ts:240` |
| Settings page edits | `GET /api/templates`, `POST /api/templates:save`, `POST /api/templates:reset` | `TemplatesService` `packages/hub/src/settings-card-services.ts:320` over `createTemplateOps` `src/templates/template-ops.ts:142`; routes in `packages/hub/openapi.yaml:15965,16082,16163` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| First message of a thread | string, sent as `initialMessage.text` | `spec.messageFor` `src/launch/start.ts:352,375` into `src/t3/rpc.ts:214` |
| Follow-up turn text (Answer, Wake) | string | `src/t3/wake.ts:48`, `createWakeText` `:48`; `src/launch/runners.ts:214,222` |
| Ending nudge | 2 strings | `src/t3/ending.ts:2,9`, sent at `packages/hub/src/automation/delivery.ts:110 (deleted in #4459)` |
| Settings preview | rendered string | `render` `src/templates/template-ops.ts:21`; the hub's `templates` service (`src/templates/template-ops.ts:2`) has no preview verb, and `packages/hub/src/sandbox-preview.ts:1-3` answers `POST /api/templates/{action}/preview` for the sandbox hub only |
| Seed text per action | file name map | `TEMPLATE_SEED_FILES` `src/templates/templates.ts:214` |
| Variable names per action (for the settings page) | `Map<TemplateAction, Set<string>>` | `recordVariables` `src/templates/templates.ts:235` |

## Formats

| Type | Defined | Runtime check |
|---|---|---|
| Template language | `{{name}}`, plus `{{owner.name}}` and `{{owner.login}}` from the config's `owner` (docketship#3293); `VARIABLE` regex `src/templates/templates.ts:155` | `substitute` throws when a variable is missing (`src/templates/templates.ts:147-153`); an override that throws is logged and skipped unless `strict` (`:260-267`) |
| `TemplateAction` | 10 names `src/templates/templates.ts:186` | TS union. `approve-issue.md`, `cleanup-repo.md`, `verify-issue-auto.md` are not in it, so they cannot be overridden. |
| Variable sets | `Record<string, string>` built by `issueVars`, `rowVars` `src/templates/briefs.ts:18,32`, `ruleVars` `src/templates/templates.ts:348`, `capabilityVars` `:297` | none; 70 distinct `{{...}}` names across the 37 files, checked only when a render runs |
| Brief contents | prose with fixed anchors read back by hooks: `this story's record:` `_issue-steps.md:1`, `Policy: merge=` `context-bundle.ts:228`, `Merge: <verdict>` `t3/wake.ts:39` | none; hooks match with regexes (`src/hooks/goal-stop-cap.ts:39`, `src/hooks/ask-gate.ts:25,31`) |
| Ending grammar | `_contract.md:18-29` | parsed by 6 regex sites (see `t3-boundary.md`) |

## Depends on, used by

- Imports from: `src/templates/brief-lines.ts`, `src/config/env-file.ts`, `src/ports`, `src/core/provider-profile.ts`, `src/producer/picker/async-lookups.ts` (`template-source.ts:7`), `src/policy/repo-file.ts` (`template-source.ts:8`), `packages/hub/src/rows/action-target.ts`, `src/templates/context-bundle.ts`.
- Files in `src/` and `packages/*/src` whose text matches `templates/`, `template-source` or `templates.js` (some match a comment only): `body-template-cli.ts`, `page/settings-page.tsx`, `page/settings-api.ts`, `brief-lines.ts`, `core/answer-pass.ts`, `template-ops.ts`, `launch/runners.ts`, `frame/serve.ts`, `t3/wake.ts`, `start.ts`, `template-source.ts`, `config.ts`, `context-bundle.ts`, `packages/hub/src/serve-live.ts`, `journal-export.ts`, `row-launch-verbs.ts`, `message-inputs-live.ts` and `sandbox-preview.ts`.
- `src/t3/wake.ts` and `src/t3/ending.ts` render and hold brief text but live in the T3 directory.

## Documented

| Doc | Match |
|---|---|
| `reqts/brief-2-template-sources.md`, `reqts/views-3-repo-templates.md`, `reqts/views-4-body-templates.md` | Cited by code comments (`templates.ts:11`, `template-source.ts:1`). Not compared line by line. |
| `reqts/thread-endings.md:23-36,51,57` | Five kinds. `_contract.md:22-28` has seven. Drifted. |
| `reqts/start-queue.md` | `_work-rules.md` carries the `--maxWorkers=2` rule it cites. Matches in intent; not diffed. |
| `CLAUDE.md` (repo) | States golden regeneration and "Partials start with `_`". Matches `tests/unit/brief-templates.test.ts` use. |
| `docs/analysis/2026-10-29-v1-architecture-review.md` item 17 | Says the grammar has five copies and `wake.md` re-sends the rules. Now 10 copies (see `t3-boundary.md`). `wake.md:3,5` still re-sends `{{workRules}}` and `{{contract}}`. |
| README in `src/templates/` | none; no file lists the 37 templates and which action renders each. |

## Clarity

Grade 3 of 5.

1. `src/templates/_contract.md` (1,058 words) and `_work-rules.md` (1,242 words) go into the Start brief (`start-goal-issue.md:6,8`) and the Wake brief (`wake.md:3,5`). The golden `tests/fixtures/brief/golden/full-start-issue.txt` is 3,323 words.
2. The substitution language has no conditionals or loops, so branching lives in TypeScript: `brief-lines.ts:9,35,67,79` return prose fragments keyed by `parks` and `mcp` booleans, and `_contract.md` carries `{{decisionEnding}}`, `{{checksWake}}`, `{{recommendUnit}}` slots (`_contract.md:13,20,22`). A reader must open both files to see one brief.
3. Prose fragments sit in four places: `.md` files, `brief-lines.ts`, `src/templates/briefs.ts:44,111-123`, and `src/t3/ending.ts`.
4. `src/templates/templates.ts:32-113` has seven near-identical functions (`issueStatusCommand`, `epicVerifyCommand`, `verifyLiveCommand`, `bodyTemplateCommand`, `storyRelatedCommand`, `raptorCommand`, `policyCommand`) differing in a subcommand and an env name.
5. `src/templates/templates.ts:321` `ciNodeMajor` walks up from the templates directory to the first `.nvmrc` to fill a template variable, and throws when none exists (`templates.ts:301`); a brief render depends on the filesystem layout.
6. 70 variable names in 37 files and no file lists them; `recordVariables` (`templates.ts:199`) records names at render time for the settings page only.
7. `src/templates/briefs.ts` exports 9 builder functions of 4 to 5 positional parameters each with default `[]` layers (`:51`, `:83`, `:127`).

## Tests

At the boundary: `tests/unit/brief-templates.test.ts` and `tests/unit/brief-goldens.test.ts` compare rendered output to 19 golden files byte for byte; `tests/unit/start-briefs.test.ts` renders through the starter; `tests/integration/brief-template-sources.test.ts` and `tests/unit/repo-templates.test.ts` read personal and repo layers; `tests/unit/brief-provider-profile.test.ts` renders per profile.

Against internals: `tests/unit/template-snapshot.test.ts` (the snapshot function), `tests/unit/cleanup-brief.test.ts`.

Gap: no test checks that every `{{name}}` in a packaged file is supplied by every caller of that file; a missing variable throws at runtime on the first render of that path. The 19 golden files (`ls tests/fixtures/brief/golden`) carry no name for `wake`, `verify-issue`, `repro-issue`, `cleanup-repo` or `body-*`; other tests (`wake-text.test.ts`, `cleanup-brief.test.ts`) render some of them.

Prune candidates: none by call-count.

## Lean-down

| Candidate | Evidence |
|---|---|
| Resend of `{{workRules}}` and `{{contract}}` on Wake | `wake.md:3,5`; the first message already holds both. Prior review item 17 proposes a pointer line. Not yet done. |
| `src/t3/ending.ts` nudges C2, C3 | duplicate `_contract.md:18-29`; generate from one source. |
| `_contract.md`, `ENDING_NUDGE`, `SKILL.md`, `reqts/thread-endings.md` | 10 copies of one grammar (see `t3-boundary.md`). |

## Questions for James

- Should the ending grammar be one file that generates `_contract.md`, both nudges, and the skill text?
- Should Wake send the event and one pointer line instead of 2,300 words of rules?
- Should `approve`, `cleanup` and `verify-auto` join `TEMPLATE_ACTIONS` so a repo can override them?
