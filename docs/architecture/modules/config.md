# config: the files and variables that tell the hub, the agent and the CLI where T3, GitHub, the repos and its own state directory are

Paths: `src/config/config.ts`, `src/config/local-config.ts`, `src/config/env-file.ts`, `src/config/registry.ts`, `src/config/saved-view.ts`
Size: 547 source lines in 5 files (`wc -l`: config 209, local-config 94, env-file 62, registry 154, saved-view 28); tests 8 unit files matched by name (`config`, `config-block`, `config-fault`, `config-retry-pick`, `env-file`, `local-config`, `model-select-env-file`, `registry-write-epic-ids`; the three `config-*` files were matched by name only), 1 integration file (`hub/row-launch-config-blocked`), 0 contract files.

## Inputs

| Input | Format | Entry point |
|---|---|---|
| `~/.config/docketship/config.json` (or `--config <path>`) | `ConfigSchema` (`src/config/config.ts:102`), zod, `readJson` (`src/state/json-file.ts:60`) throws on a missing file, bad JSON or a schema miss | `loadConfig` at `src/config/config.ts:196`; default path built at `src/cli/args.ts:26,29` |
| `local.json` (default `<config dir>/local.json`) | `LocalConfigSchema`, strict zod (`src/config/local-config.ts:24`) | `loadLocalConfig` at `src/config/local-config.ts:32`; path default at `src/config/config.ts:196` |
| Registry `projects.json` (`registryPath`, `src/config/config.ts:133`; no default there, and the hub falls back to `<config dir>/projects.json` through `withHubRegistryPath`, `packages/hub/src/serve-live.ts:153`) | `JSON.parse(...) as unknown`, then per-field `typeof` checks; no schema | `readRegistry` at `src/config/registry.ts:81` |
| Workspace default config (`config.defaultConfigPath`) | `DefaultConfigSchema`, zod | `loadDefaultConfig` at `src/policy/default-config.ts:30` |
| `~/.config/docketship/env` (`KEY=VALUE` lines) | hand-parsed with a regex (`src/config/env-file.ts:14`) | `readEnvFile` at `src/config/env-file.ts:54`, `withEnvFile` at `:52` |
| `DOCKETSHIP_<suffix>` variables | `readEnv(env, suffix)`; empty counts as unset | `src/config/env-file.ts:9` |
| Variables named inside the config (`environments[].tokenEnv`, `t3Connect.accessTokenEnv`, `dpopKeyEnv`) | env name string; value read at use | `src/t3/environments.ts:43` |

The full list of config files and variables, with every reading file:line, is in `docs/architecture/data-inventory.md` under "Config sources".

## Outputs

| Output | Format | Exit point |
|---|---|---|
| `Config` object passed to the hub, the agent and the CLI commands | `z.infer<typeof ConfigSchema>` (`src/config/config.ts:190`) | `packages/hub/src/serve-live.ts:336`, `packages/agent/src/sweeps-live.ts:31` |
| `RegistryProject[]` with local checkout dir and default-config policy filled in | `RegistryProject` (`src/config/registry.ts:8`) | `src/config/registry.ts:64` |
| `local.json` rewritten with new `views` | `writeJson(path, { ...loadLocalConfig(path), views })` | `src/config/local-config.ts:38`, called by `saveLocalViews` (`src/config/local-config.ts:38`), which the saved-views operations in `src/templates/view-ops.ts` call |
| Registry rewrites by `docketship init`, `doctor` | `writeJson(registryPath, ...)` | `src/onboard/steps.ts:134`, `src/cli/commands/doctor-cli.ts:170` |
| Merged environment for the hub, the agent and `swarm` | `NodeJS.ProcessEnv` (variable already set wins) | `src/config/env-file.ts:52`; callers `packages/hub/src/serve-live.ts:330`, `packages/agent/src/cli-main.ts:26`, `src/cli/commands/swarm-cli.ts:120` |
| `SavedView` list for the page | `SavedViewSchema` (`src/config/saved-view.ts:10`) | `src/templates/view-ops.ts` (`createViewOps`), served by the hub's views service in `packages/hub/src/settings-card-services.ts:334` |

## Formats

| Type | Defined at | Runtime schema on read |
|---|---|---|
| `Config` | `src/config/config.ts:100-162` | zod (`readJson`, `src/state/json-file.ts:60`) |
| `ThreadSettings`, `ProviderInstance`, `ModelSelectSchema` | `src/config/config.ts:26,36,57` | zod |
| `LocalConfig` | `src/config/local-config.ts:24` | zod, `.strict()` |
| `RegistryProject` | `src/config/registry.ts:8-52` | None. Each field is checked by hand in `readRegistry` (`:58-130`); an invalid value warns on stderr and is dropped. |
| `DefaultConfig` | `src/policy/default-config.ts` | zod |
| `SavedView` | `src/config/saved-view.ts:10-20` | zod |

Types defined twice: the `modelSelect` shape is `ModelSelectSchema` (`src/config/config.ts:26`) and is reused by `packages/hub/src/settings-card-services.ts:99` and `serve.ts:419`, so one definition. `RegistryProject` (`src/config/registry.ts:8`) and the zod schemas for policy keys in `src/policy/` describe the same fields twice: `registry.ts:81-125` copies each key by hand and `POLICY_KEYS` (`src/policy/keys.ts:64`) lists them again.

## Depends on, used by

- Imports from: `src/state/json-file.ts`, `src/config/project-path.ts`, `src/policy/` (`default-config`, `keys`, `resolver`), `src/page/view-ids.ts` (from `src/config/saved-view.ts:2`), `zod`, `node:fs`, `node:os`.
- Imported by: 61 files under `src/` (`rg -l` for `config.js`, `local-config.js`, `registry.js`, `env-file.js`, `saved-view.js`). Process entry points that call `loadConfig` outside the hub and the agent: `audit-cli.ts:41`, `audit-daily-cli.ts:108`, `body-template-cli.ts:100`, `doctor-cli.ts:105`, `bind-cli.ts:31`, `explain-cli.ts:196`, `issue-status-cli.ts:183`, `migrate-overrides.ts:215`, `policy-cli.ts:65`, `swarm-cli.ts:124`, `threads-cli.ts:40`, `verify-daily-cli.ts:103`, `github-app/relay-login.ts:171`, `onboard/init-cli.ts:116`, `onboard/context.ts:44`, `mirror-sync-cli.ts:40`.

## Documented

| Doc | Matches the code? |
|---|---|
| `config.example.json` | Named in the missing-config error at `src/config/config.ts:186`; not line-checked against `ConfigSchema`. |
| `reqts/config-3-personal-settings.md` | Not line-checked this session. |
| Comment at `src/config/config.ts:67` | Says the state directory holds "`picker.db` (option and tracker snapshots)". The directory also holds `hub.sqlite` (`packages/hub/src/serve-live.ts:534`), the `hub-journal` directory (`:516`) and `clones/` (`src/config/local-config.ts:51`). |
| Comment at `src/config/config.ts:133` | `src/config/config.ts:46` marks claude-conductor as retired. This comment names conductord's `conductor.db`. |
| `src/config/config.ts:187` comment | Says the shared store is "behind the synced GitHub reader"; the hub opens it with `openStateStore` (`packages/hub/src/serve-live.ts:461`) and keeps its pending starts (`packages/hub/src/pending-starts.ts`), the story budget (`packages/hub/src/budget-service.ts`) and its ledger sync (`packages/hub/src/ledger-sync.ts`) in it. |

## Clarity

Grade 3 of 5. The zod schema for `config.json` is complete and commented. The grade drops for these reasons.

- Two readers disagree on where the state directory is. `Config.stateDir` defaults to `~/.local/state/docketship` (`src/config/config.ts:67,131`), and `src/audit/ledger-source.ts:9` rebuilds that same path from `homedir()` instead of reading the config. A `stateDir` override leaves `audit`, `audit-daily` and `explain` reading the default path.
- Registry parsing is 70 lines of hand-written `typeof` checks (`src/config/registry.ts:62-135`) next to zod everywhere else, and a bad field writes to `process.stderr` (`:63,69,84`) instead of returning an error.
- `config.ts` mixes the schema, the default paths (`:65-70`), the model-selection validator (`:203`) and the reasoning-level validator (`:218`).
- Settings keys: the model-select override and the thread limits live in the shared prefs (`MODEL_SELECT_KEY` `src/model-select/store.ts:2`, `THREAD_LIMITS_KEY` `src/limits/store.ts:48`); no source reads `model-select.json` or `thread-limits.json` any more.
- Product names: `PICKOWN-3`, `PICKER-14`, `conductord`, `claude-conductor` in comments (`src/config/config.ts:46,66,116,127`) point at retired systems.
- `loadConfig` fills `localConfigPath` after parsing (`src/config/config.ts:214`), so `Config.localConfigPath` is typed optional (`:135`) although `loadConfig` always sets it.

## Tests

Boundary: `tests/integration/hub/row-launch-gates.test.ts` runs the hub. Unit: `tests/unit/config.test.ts`, `local-config.test.ts`, `env-file.test.ts` call the pure functions with temp files or injected `exists`, which is the right level for these modules. `tests/unit/registry-write-epic-ids.test.ts` covers registry writes. Prune candidates: none identified; `config-block`, `config-fault` and `config-retry-pick` were matched by name only and need a read before they are called config tests.

## Lean-down

| Candidate | Search that bears on it |
|---|---|
| `DEFAULT_CONFIG_DIR` duplicate path literals `~/.config/docketship/github-app.pem` and `relay-session` (`src/config/config.ts:155,166`) | Callers: `rg "github-app.pem\|relay-session" src scripts` (`src/adapters/github-app-register.ts:96,160` build the same paths separately). |
| `config.registryPath` default under `~/Sites/system/master/` (`src/config/config.ts:120`) | Blocked: `onboard/context.ts:50` and the registry itself live there. |
| `EMPTY_LOCAL_CONFIG` (`src/config/local-config.ts:29`) | Not searched this session. |

## Questions for James

- Should the registry (`projects.json`) get a zod schema and a failing load, or keep the skip-and-warn behavior at `src/config/registry.ts:69-75`?
- Should `audit`, `audit-daily` and `explain` read `stateDir` from `config.json`, or go through the hub's API for ledger data?
