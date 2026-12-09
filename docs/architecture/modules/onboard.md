# onboard: walks a new machine through setup (`docketship init` and `/setup`) and reads the host and T3 theme for the page

Paths: `src/onboard/`, `src/host/theme-setup.ts`, `src/host/host-appearance.ts`
Size: 1146 source lines in 10 files (onboard 816, theme-setup 274, host-appearance 56); tests 3 unit files, 4 integration files, 0 contract files (`onboard-init`, `onboard-setup`, `theme-setup`, `host-appearance`, `theme-auto-match`, plus `tests/helpers/onboard-fixture.ts`).

## Inputs

| Input | Format | Entry point |
|---|---|---|
| `docketship init [--config] [--t3-url] [--checkouts]` argv and a TTY | `InitSeams` (ask, log, checkoutsFlagged) `src/onboard/init-cli.ts` | `initMain` `src/onboard/init-cli.ts:88`, `initContext` `src/onboard/init-cli.ts:114`; wired in `src/cli/init.ts:6` |
| Hub `setup` service HTTP (`GET /api/setup`, `POST /api/setup:apply-repos`, `:apply-repo-setup`, `:record-choice`, `:sign-in`, `:apply-first-view`) | zod bodies in `src/onboard/service.ts` (`ReposBody` `:30`, `SetupBody` `:31`, `ChoicesBody` `:34`) | `createSetupService` `src/onboard/service.ts:54`, run on the machine by the agent (`packages/agent/src/machine-ops.ts`) and reached through `SetupService` `packages/hub/src/machine-service.ts:82`; routes in `packages/hub/openapi.yaml:5273` |
| Machine facts (config path, checkout roots, `gh` token, T3 URL) | `OnboardContext` `src/onboard/types.ts:12` | `buildOnboardContext` `src/onboard/context.ts:41`, `defaultCheckoutRoots` `src/onboard/context.ts:15` |
| GitHub viewer, repo list and repo state through the `gh` port | `Viewer` `src/onboard/github.ts:9`, `RepoCandidate` `src/onboard/types.ts:43`, `RepoState` `src/onboard/github.ts:77` | `readViewer` `:16`, `repoCandidates` `:67`, `readRepoState` `:96` |
| Declined apps and untracked repos | `onboarding.json` `{ declinedApp[], untracked[] }`, zod `ChoicesSchema` `src/onboard/choices.ts:6` | `readChoices` `src/onboard/choices.ts:12` |
| macOS appearance (`defaults read -g AppleInterfaceStyle`) | stdout `Dark` or exit 1 "does not exist" | `readHostAppearance` `src/host/host-appearance.ts:38` |
| Theme report POSTed by a T3 `html_render` frame (`POST /api/t3-theme-report` on the hub, one-time token; the hub forwards it to the machine's agent) | zod body of 8 CSS variables | `ThemeSetup.report` `src/host/theme-setup.ts:120` (implementation `:202`), `createThemeSetup` `:164`; route `THEME_REPORT_PATH` `packages/hub/src/theme-report.ts:6` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| Per-step state (`who`, `machine`, `repos`, `repo-setup`, `events`, `first-view`) | `StepReport[]` with `Detection<G>` (`done`, `gap`, `blocked`) `src/onboard/types.ts:10,85` | `detectAll` `src/onboard/steps.ts:300`, `resumeAt` `src/onboard/steps.ts:321` |
| Machine config file and an empty registry | JSON under `~/.config/docketship/` | `writeMachineConfig` `src/onboard/steps.ts:105` |
| Tracked repos added to the registry | `{ added: string[] }` | `applyRepos` `src/onboard/steps.ts:148` |
| Per-repo setup: `epic` label, starter epic issue (GitHub writes) | `RepoApplyResult` `src/onboard/types.ts:92` | `applyRepoSetup` `src/onboard/steps.ts:205`, `createEpicLabel` `src/onboard/github.ts:106`, `createStarterEpic` `src/onboard/github.ts:110` |
| Pref write for the first view | `{ view: 'needs-me', url }` | `applyFirstView` `src/onboard/steps.ts:268` |
| Relay sign-in (GitHub App device flow) | `signIn` state in `GET /api/setup` | `POST /api/setup:sign-in`, `signIn` `src/onboard/service.ts:99` |
| Saved T3 theme as the last rule of `GET /theme.css`; setup thread launched in T3 | `ThemeSetup.css()` string; `start()` returns `{ threadId }` | `src/host/theme-setup.ts:116-125` |
| `light`, `dark` or `null` | `HostAppearance` `src/host/host-appearance.ts:3` | `readHostAppearance` |
| Terminal prompts and progress lines | text | `promptsFor` `src/onboard/init-cli.ts:65` |

## Formats

| Type | Defined | Runtime check |
|---|---|---|
| `StepId`, `Detection<G>`, `StepReport`, `StepGaps` | `src/onboard/types.ts:5,8,77,68` | compile-time only |
| `OnboardChoices` | `src/onboard/types.ts:32` and `ChoicesSchema` `src/onboard/choices.ts:6` | zod; the interface repeats the schema (defined twice) |
| `RepoSetupRow`, `RepoEvents`, `EventTier` | `src/onboard/types.ts:45,61,59` | request bodies parsed by zod in `src/onboard/service.ts`; the interface is hand-written |
| Theme report body | `PAGE_ROLES` pairs `src/host/theme-setup.ts:18` | zod in `report` |
| `HostAppearance` | `src/host/host-appearance.ts:3` | string compare to `Dark` |

## Depends on, used by

- Imports from: `ports`, `config`, `env-file`, `json-file`, `producer/issue-graph/fetch`, `launch/start-queue`, `github-app` (`relay-login`, `setup`), `cli/args`, `t3` (`client`, `provider-fallback`), `model-select`, `page` (`theme-palettes`, `t3-synced`), `util`.
- Imported by (`rg -l` over `src` and `packages/*/src`): `src/onboard/`: `src/page/setup-page.tsx`, `src/cli/init.ts`, `packages/agent/src/machine-ops.ts`, `packages/agent/src/machine-live.ts`. `theme-setup` and `host-appearance`: `packages/agent/src/machine-ops.ts`, `packages/agent/src/machine-live.ts`. (deleted in chore/docketship-audit-cleanup)
- `src/host/theme-setup.ts:5-6` imports from `src/page/` (the browser bundle), so server code depends on browser-side palette files.

## Documented

| Doc | Matches code? |
|---|---|
| `reqts/onboarding-wizard.md` | Drift at line 40 and line 57: it names `~/.config/t3-work-picker/config.json` and `onboarding.json`; `DEFAULT_CONFIG_DIR` is `~/.config/docketship` (`src/config/config.ts:65`). Line 15 cites `classify.ts:21` for the `epic` label rule. `docs/architecture/modules/config.md` covers the config dir. |
| `reqts/picker-switcher-and-theme.md` | Describes themes, the `picker.autoMatchT3Theme` pref and `chrome-headless-shell` colour scheme; matches `src/host/host-appearance.ts:25-27`. It does not name `src/host/theme-setup.ts`. |
| `reqts/onboarding-wizard-mockup.html` | Mockup only. |
| `src/host/theme-setup.ts:12-14` comment | The only description of the report-token protocol (story #379). |

## Clarity

Grade 4 for `src/onboard/`, 3 for the three root files.

- `src/onboard/types.ts:1-84` states the step contract that both front ends share; each step is `detect`, `gap`, `apply`.
- `src/onboard/steps.ts` is 281 lines and mixes six steps: machine config write (`:86`), repo add (`:119`), repo setup (`:167`), event tiers (`:200`), first view (`:226`) and detection (`:258`).
- `src/onboard/relay-notice.ts:2` holds the one string setup and `doctor` print when the config has no relay. `writeMachineConfig` writes a `relay` block only when both `DOCKETSHIP_RELAY_*` variables are set.
- `src/host/theme-setup.ts` (274 lines) launches a T3 thread through `T3Client`, serves a token-gated report endpoint, and renders CSS. It sits outside `src/launch/` and `src/t3/`, and is not part of onboarding steps.
- `src/host/theme-setup.ts:128-160` builds an HTML frame with a script as an array of string lines.
- `src/host/host-appearance.ts:38-56` branches on `defaults` stderr text (`/does not exist/i`) and retries on empty stdout to survive event-loop stalls (comment `:25-27`).

## Tests

| Test | Boundary or internal |
|---|---|
| `tests/integration/hub/hub-setup.test.ts`, `tests/integration/hub/machine-facts.test.ts` | HTTP boundary on the hub's `setup` and `machine` services over a real agent link. Keep. `tests/integration/onboard-setup.test.ts` (deleted in #2368) held the bridge's `/api/setup` cases. |
| `tests/integration/onboard-init.test.ts` (20 cases, 7 call-count asserts) | CLI boundary with fake prompts; call counts pin prompt order. |
| `tests/integration/theme-setup.test.ts` (deleted in #2368) | Held the HTTP boundary for the theme setup with a fake T3. `tests/integration/hub/machine-facts.test.ts` mirrors its cases through the agent. |
| `tests/unit/host-appearance.test.ts` (9 cases) | Fake `run`; pins the stderr text branches. Reasonable. |
| `tests/unit/theme-auto-match.test.ts` (deleted in chore/docketship-audit-cleanup; 26 lines, 2 cases, 3 call-count asserts) | Small; counts calls to `start`. |
| `tests/helpers/onboard-fixture.ts` | Shared fixture; no tests of its own. |
| Real `gh` reads in `src/onboard/github.ts` | Covered only through the fake `gh` port. No contract test against `gh` output shape. |

## Lean-down

| Candidate | Evidence |
|---|---|
| `ContextOptions`, `RepoSetupApplyRow`, `ThemeSetupDeps`, `HostAppearanceDeps` exports | 0 references outside own file in `src` and `tests`. Drop `export`. |
| `execDefaults`, `DEFAULT_T3_SETTINGS_PATH`, `InitSeams` exports | 0 `src` references outside own file; 1 test file each. |
| `OnboardChoices` interface | Replace by `z.infer<typeof ChoicesSchema>`. |

## Questions for James

- Should `src/host/theme-setup.ts` move out of onboarding (it launches a thread and serves CSS)?
- Should `reqts/onboarding-wizard.md` be updated for the `~/.config/docketship` rename (#1428 owns the rename)?
