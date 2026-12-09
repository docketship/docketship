# policy: resolves each repo's merge, staleness, autostart and model rules from four layers and shows them

Paths: `src/policy/`, `src/config/repo-policy.ts`, `src/config/model-policy.ts`, `src/cli/commands/policy-cli.ts`
Size: 636 source lines in 9 files; tests 7 unit files, 11 integration files, 0 contract files (counted by import of these paths).

## Inputs

| Input | Format | Entry point |
|---|---|---|
| `.github/docketship.yml` in each tracked repo (GitHub contents API, ETag revalidated) | YAML parsed, then `PolicySchema` (strict zod) at `src/policy/keys.ts:7` | `readRepoFile` `src/policy/repo-file.ts:45` |
| Default config file (`defaultConfigPath`: policy, views, members, ceiling) | `DefaultConfig` `src/policy/default-config.ts:18`, parsed by `readJson` (`src/state/json-file.ts:60`) | `loadDefaultConfig` `src/policy/default-config.ts:30` |
| Registry entry in `projects.json` (key overrides, `roles.parent.model`, `parent`, `provider`) | `Partial<Record<PolicyKey, unknown>>` and untyped `unknown` records | `resolvePolicy` `src/policy/resolver.ts:44`, `createModelPolicy` `src/config/model-policy.ts:76` |
| `gh api user` (viewer login) | `z` parse inside `readViewerLogin` | `src/policy/viewer.ts:23` |
| CLI argv for `docketship policy` | `[--config] [--scope] <repo>` string array | `policyMain` `src/cli/commands/policy-cli.ts:100` |
| Git work tree of the default-config repo | `GitRunner` port | `syncDefaultConfig` `src/policy/config-repo.ts:14` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| `ResolvedPolicy` (13 keys, each with value and layer) | `Record<PolicyKey, ResolvedKey>` `src/policy/resolver.ts:13` | `resolvePolicy` `src/policy/resolver.ts:44` |
| Repo override or `null` (absent, invalid, never read) | `PolicyValues \| null` | `readRepoFile` `packages/hub/src/github.ts:134` |
| Brief `Policy:` line | `RepoPolicyLine` from `src/templates/context-bundle.ts` | `createRepoPolicy` `src/config/repo-policy.ts:9` |
| Model for a Start | `{ modelSelection: { instanceId, model }, policyModel } \| { reason }` `src/config/model-policy.ts:20` | `createModelPolicy` `src/config/model-policy.ts:76` |
| Viewer role gate (allow or deny an action op) | `RoleGate` `src/policy/viewer.ts:62` | `createRoleGate` `src/policy/viewer.ts:77` |
| Commit and rebase of the default-config clone | `Promise<boolean>`, `ConfigRepoConflictError` | `commitDefaultConfig` `src/policy/config-repo.ts:55` |
| `docketship policy` stdout: key, value, layer lines, or `--scope` merge fields | text; exit code 0, 1 (resolve failure) or 2 (usage error) | `runPolicy` `src/cli/commands/policy-cli.ts:79`, `resolveShowFields` `src/cli/commands/policy-cli.ts:33` |

## Formats

| Type | Defined | Runtime check |
|---|---|---|
| `PolicyValues` | `src/policy/keys.ts:9` (from `PolicySchema`) | zod, strict, on the override file and the default config |
| `PolicyKey`, `POLICY_KEYS` | `src/policy/keys.ts:38`, `:53` | compile-time only; `merge_method` is in the schema but not in `POLICY_KEYS` (`src/policy/keys.ts:28` comment, schema entry `:29`) |
| `PACKAGE_DEFAULTS` | `src/policy/keys.ts:61` | none; only 8 of 13 keys have a default (`risk`, `auto_merge`, `scope_risk`, `merge_hold`, `stale_after`, `epic_stale_after`, `stall_limit`, `approval_labels`) |
| `Member` | `src/policy/default-config.ts:12` | zod `MemberSchema` |
| `RepoFileHeld` (policy, etag, checkedAt, invalid) | `src/policy/repo-file.ts:16` | none (in-memory) |
| Registry entry as read by `model-policy` | none; `Record<string, unknown>` walked with `isRecord` (`src/config/model-policy.ts:36`) | none. `src/config/registry.ts:8` defines `RegistryProject` and `readRegistry` (`:81`); this file does not use them |
| `ProviderInstance` | `src/config/config.ts` | defined once |
| `GitHubPort` pick `{ run }` | `src/ports/` | none |

No type here is defined twice. The registry shape is read three ways: `registry.ts`, `local-config.ts` `overlayLocal`, and the raw walk in `model-policy.ts`.

## Depends on, used by

- Imports from: `ports`, `util`, `core` (`action-spec`, `model`), `producer` (`common/git`, `picker/async-lookups`, `picker/tracker`, `issue-graph/fetch`), `config`, `local-config`, `registry`, `json-file`, `saved-view`, `project-path`, `packages/hub/src/github-read/policy-source.ts`, `context-bundle`.
- Imported by (from `rg -l` over `src` and `packages/*/src` for imports of these paths): `src/cli/commands/audit-cli.ts`, `src/launch/model-pick.ts`, `src/model-select/cell-problem.ts`, `src/cli/commands.ts`, `src/t3/provider-fallback.ts`, `src/launch/start.ts`, `src/templates/view-ops.ts`, `src/config/registry.ts`, `src/templates/template-source.ts`, `src/github-writes/merge-pr.ts`, `src/cli/commands/threads-cli.ts`, `packages/agent/src` (`sync-live`, `sweeps-live`, `t3-live`), and in `packages/hub/src`: `serve-live`, `serve`, `github`, `automation-github`, `row-github-verbs`, `row-launch-verbs`, `github-read/policy-source`, `rows/role-gated-rows`.

## Documented

| Doc | Matches code? |
|---|---|
| `reqts/config-2-repo-override-file.md` | Mostly. Line 5 and the bottom line name the product `t3-work-picker policy`; the binary is `docketship policy` (`src/cli/commands.ts:226`). `src/policy/repo-file.ts:13` holds `ABSENT_RECHECK_MS`, 10 minutes, as the doc says. |
| `reqts/start-model-from-policy.md:15` | Describes copying conductor's `lib/master_policy.py`. The repo memory marks claude-conductor retired; the comment at `src/config/model-policy.ts:9` repeats the dead reference. |
| `reqts/config-3-personal-settings.md`, `reqts/config-4-migrate-overrides.md` (deleted in #2013), `reqts/views-3-repo-templates.md`, `reqts/merge-hold-labels.md`, `reqts/autostart-repo-allowlist.md` | Each covers one key or layer. No single doc lists the 13 keys and their layers. `docs/architecture/modules/config.md` mentions policy briefly. |
| `--help` for `docketship policy` | One usage line (`src/cli/commands/policy-cli.ts:23`). The `--scope` meaning is only in the code comment at `:26`. |

## Clarity

Grade 3.

- `src/policy/keys.ts:7-30` holds the schema, with 13 keys, and the 8 defaults at `:57` sit apart from it, so a reader has to cross-reference to learn a key's default.
- `src/policy/keys.ts:28-29` keeps `merge_method` out of `POLICY_KEYS`, so `docketship policy` never prints it and the layer resolver never resolves it.
- `src/config/model-policy.ts:9-11,36-62` reads the registry as `unknown` records with hand-written guards (`isRecord`, `nonEmptyString`) in place of zod or `registry.ts` types.
- `src/config/model-policy.ts:62-72` picks the newest model by regex over slug names (`claude-<name>-<version>`), which couples policy to model naming.
- `src/cli/commands/policy-cli.ts:33-52` flattens risk, ship, merge and decide into fields that mirror a retired tool's output (`master-policy show`); `decide` is always `guess`.
- `src/policy/viewer.ts` holds viewer identity and role gating, which is a different concern from policy keys.

## Tests

| Test | Boundary or internal |
|---|---|
| `tests/integration/policy-cli.test.ts` (23 cases) | CLI boundary with a fake `gh`. Keep. |
| `tests/unit/role-gate.test.ts` (7 cases), `tests/integration/hub/rows-viewer.test.ts`, `tests/integration/hub/live-viewer-prefixes.test.ts` | Role gate unit tests, and the hub's HTTP boundary for the viewer. `tests/integration/role-gate.test.ts` (deleted in #2368) held the bridge's HTTP cases. |
| `tests/integration/brief-policy.test.ts` | Brief output. Keep. |
| `tests/unit/model-policy.test.ts` (13 cases, 0 call counts) | Unit on a factory; observable results only. Keep. |
| `tests/unit/repo-file-path.test.ts` (deleted in #2252) | Pinned one constant; `REPO_FILE_PATH` is a constant. |
| `tests/unit/shell/policy-source.test.ts` | Unit on `createPolicySource` in `packages/hub/src/github-read/policy-source.ts`, not on this module. |

`rg -l "ConfigRepoConflictError|syncDefaultConfig|commitDefaultConfig" tests` returns no file, so `src/policy/config-repo.ts` (93 lines) has no direct test; its only caller is `src/templates/view-ops.ts:4`.

## Lean-down

| Candidate | Evidence |
|---|---|
| `RepoFileReaderOptions`, `RepoFileReader` exports | `/tmp/ue.sh` shows 0 outside references in `src` and `tests`; they are return and parameter types only. Drop `export` or keep as a documented contract. |
| `ModelPolicyOptions`, `PolicyIo` exports | 0 outside references. |
| `runPolicy` export | 0 `src` references; 1 test file references it. Needed by that test. |
| `src/config/repo-policy.ts` (17 lines) | One function; one importer family. Merge into `packages/hub/src/github-read/policy-source.ts`. |
| `tests/unit/repo-file-path.test.ts` (deleted in #2252) | See Tests. |

## Questions for James

- Should `merge_method` join `POLICY_KEYS` so `docketship policy` prints it?
- Should `model-policy.ts` read the registry through `src/config/registry.ts` types instead of raw records?
- Should `src/policy/viewer.ts` move to `packages/hub/src/rows/` (it gates actions, not policy keys)?
