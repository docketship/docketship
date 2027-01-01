# cli: routes `docketship <subcommand>` argv to 53 handlers, each loaded on demand

Paths: `src/cli.ts`, `src/cli/`
Size: 616 source lines in 12 files (`cli.ts` 62, `cli/commands.ts` 394, `cli/args.ts` 46, `cli/github-app.ts` 6, `cli/hooks.ts` 11, `cli/init.ts` 24, `cli/join.ts` 14, `cli/page-paths.ts` 20, `cli/setup.ts` 7, `cli/skills.ts` 10, `cli/uninstall.ts` 15, `cli/update.ts` 7); tests 6 unit files, 1 integration file, 0 contract files (`cli.test.ts`, `cli-args.test.ts`, `cli-help-hidden.test.ts`, `cli-unknown-flag.test.ts`, `cli-unknown-subcommand.test.ts`, `cli-usage-prefix.test.ts`, `integration/cli-bundle.test.ts`).

## Inputs

| Input | Format | Entry point |
|---|---|---|
| `process.argv.slice(2)` | `string[]` | `main` `src/cli.ts:29`, guarded by `isEntrypoint` `src/cli.ts:56` |
| Command table | `CliCommand { name, usage, run }` `src/cli/commands.ts:12` | `COMMANDS` `src/cli/commands.ts:26` |
| Flags per command | `node:util` `parseArgs` options plus `--config` | `parseConfigArgs` `src/cli/args.ts:34`, `parseCommandArgs` `:34` (10 callers outside `src/cli/`) |
| Entry URL of the bundle | `import.meta.url` string passed as `CliContext.entryUrl` `src/cli/commands.ts:5` | `main` `src/cli.ts:29` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| Parsed command | `Command` `src/cli.ts:11` (`{ command: string; args }`, `{ command: 'version' }` or `{ command: 'help' }`) | `parseArgs` `src/cli.ts:17` |
| Help text, one line of usages joined with `\|` | string | `helpText` `src/cli/commands.ts:402` |
| Version | `PICKER_VERSION` | `src/cli.ts:29` |
| Exit code | `process.exitCode = code` when a handler returns a number | `src/cli.ts:39` |
| One stderr line and exit code 1 on an uncaught error | text | `reportCliError` `src/cli.ts:26` |
| Resolved page script and style paths for the hub and the sandbox hub | `{ pageScriptPath, pageStylePath }` | `resolvePagePaths` `src/cli/page-paths.ts:10`, re-exported `src/cli.ts:7` |

## Formats

| Type | Defined | Runtime check |
|---|---|---|
| `Command` | `src/cli.ts:11` | none; `command` is a `string`, so the union no longer narrows by name (the feature-map guard reads `name:` lines from `commands.ts` as text instead, `src/verify/feature-map.ts:34`) |
| `CliCommand`, `CliContext` | `src/cli/commands.ts:5,12` | compile-time |
| Per-command `XIo` interfaces (`out`, `err`, injected readers) | 30 `interface *Io` declarations across `src/` (`rg -hoE "^(export )?interface [A-Za-z]*Io\b" src`) | compile-time; no shared `CliIo` type |
| Per-command usage text | 29 files declare `const USAGE` (`rg -l "const USAGE" src`), and `usage` strings in `COMMANDS` | `tests/unit/cli.test.ts` and `tests/unit/cli-usage-prefix.test.ts` check the help text |

The usage of a command is written twice: in its `COMMANDS` row and in its handler's `USAGE`. They differ for `hook`: `src/cli/commands.ts:278` says `hook goal-stop-cap`, while `src/hooks/hook-cli.ts:5-8` accepts `goal-stop-cap` and `ask-gate`.

## Depends on, used by

- Imports from: every handler module (lazily, through `await import(...)` in each `run`), `config` (`DEFAULT_CONFIG_DIR`), `entrypoint`, `version`, `util/errors`, `ports`, `onboard`, `producer`, `adapters`, `packages/hub/src/cli-main.ts` and `packages/agent/src/cli-main.ts` (the `hub`, `gh`, `gh-token` and `agent` commands), `t3` (`db`).
- Imported by: `tsup.config.ts` (entry `src/cli.ts`), `src/sandbox/commands.ts` (`resolvePagePaths`), `src/verify/feature-map.ts` (reads `commands.ts` as text), and 10 `*-cli.ts` handlers import `cli/args`.
- The built `dist/cli.js` is also run by `hooks/*.sh`, `launchd/*.plist.template` and brief templates through `src/templates/templates.ts:30-35` (`bundleCommand`).

## Documented

| Doc | Matches code? |
|---|---|
| `src/cli/commands.ts:22-25` (`docketship#1407`) | The comment states that every command is one row of `COMMANDS`, loaded on the call. Matches the table at `src/cli/commands.ts:27`. |
| `--version`, `help`, bare `docketship` | `src/cli.ts:17-18` returns `help` for an unknown subcommand and for no argument, and `main` prints help with exit code 0. An unknown subcommand therefore exits 0. No doc states this. |
| `README.md`, `docs/contributing/maintainer-runbook.md` | The runbook names `docketship init` (line 82), `drive click` (line 142) and `dist/cli.js` (line 17); the README names `docketship setup`, `update` and `uninstall`. Neither lists all 52 subcommands; the table below does. |
| Per-command reqts | Listed in the table below by file where one exists. |

## Clarity

Grade 4 for the router, 3 for the handlers.

- `src/cli/commands.ts:26-394` is a flat table of 53 rows, each a one-line lazy import. A reader finds a handler by name in one search.
- `src/cli.ts` `parseArgs` routes a name outside `COMMANDS` to `{ command: 'unknown', name }`; `main` prints `unknown command: <name>` and the help text to stderr and sets exit code 1 (docketship#2220). A bare `docketship`, `help`, `--help` and `-h` still print help to stdout and exit 0.
- Five rows build their own dependencies in the router (state store, `gh` port, env, renderer and judge adapters, close): `mirror` (`src/cli/commands.ts:94`), `state` (`:113`), `design` (`:193`), `tailnet` (`:224`) and `t3-links` (`:233`). The other 48 delegate.
- `src/cli/init.ts` holds `init`; `hub`, `gh`, `gh-token` and `agent` live in `packages/hub/src/cli-main.ts` and `packages/agent/src/cli-main.ts`; every other handler lives at `src/*-cli.ts` or inside its feature folder. Handler location has five conventions: `src/cli/`, `src/*-cli.ts`, `src/<name>.ts` (`verify-live.ts`, `done-check.ts`, `request-times.ts`), `src/<folder>/` (`frame`, `sandbox`, `hooks`, `github-app`) and `src/onboard/init-cli.ts`.
- Each handler declares its own `USAGE`, `XIo` shape and exit-code convention (`src/cli/commands/raptor-cli.ts:47`: 0, 1, 2; `src/cli/commands/audit-cli.ts:89`: 0 or 1).
- `src/cli/commands.ts:20` defines `io` with `out` and `err`; `frame` and `frame-probe` build their own `process.stdout.write` wrappers at `:115,:120`.
- Two commands are one-off measurement tools (`frame-probe`, `row-log`); they share the help line with the daily commands.

## Subcommand table

Columns: Registered = `src/cli/commands.ts` line of `name:`. Path = how the command reaches state: HTTP means a call to a running hub's API; direct means stores, GitHub, git or T3 files without the hub. Invokers = counts from `rg` this session: T = test files importing the handler module, then non-test callers by directory (S `scripts/`, H `hooks/`, C `commands/`, L `launchd/`, K `tools/`, SK `~/.claude/skills/*/SKILL.md`, B brief templates through `src/templates/templates.ts`). `0` means `rg` found no match.

| Name | Registered | Handler | Reads | Writes | Path | Invokers |
|---|---|---|---|---|---|---|
| `init` | 28 | `src/cli/init.ts:6`, `src/onboard/init-cli.ts:88` | `gh` viewer, config dir, registry | `config.json` and an empty registry; prints `docketship hub serve` as the next step | direct | T1 (`tests/integration/onboard-init.test.ts`); docs only (`src/page/setup-page.tsx:257` tells users to run it) (deleted in chore/docketship-audit-cleanup) |
| `hub` | 307 | `packages/hub/src/cli-main.ts:45` (`hub serve`, `hub sandbox`, `hub get`, `hub call`) | flags and env | `hub serve` runs the hub; `hub get` and `hub call` send requests to a running hub | `hub serve` is the hub; `get` and `call` are HTTP | `launchd/install-hub.sh:8` runs `hub serve`; tests under `tests/integration/hub/` |
| `agent` | 312 | `packages/agent/src/cli-main.ts:46` | T3 on this machine | reports threads to a hub over the agent link and runs the hub's commands on T3 (`packages/agent/src/cli.ts:1-2`) | HTTP (agent link) | `launchd/com.docketship.docketship-agent.plist.template`, `launchd/install-agent.sh` |
| `gh` | 317 | `packages/hub/src/cli-main.ts:48` | a hub's GitHub read routes (issues, pulls) | stdout | HTTP | none found beyond `src/cli/commands.ts` |
| `gh-token` | 323 | `packages/hub/src/cli-main.ts:51` | the hub's App installation token for the repo | stdout | HTTP | none found beyond `src/cli/commands.ts` |
| `lesson` | 323 | `packages/hub/src/cli-main.ts:56` | `GET /api/lessons/{id}` on a hub | stdout: the lesson text, or the row with `--json` | HTTP | `verify/features/lessons.md` |
| `state` | 113 | `src/cli/commands/state-copy-cli.ts` (wiring `src/cli/commands.ts:112-124`) | source state store, read-only | target state store | direct | `src/cli/commands/state-copy-cli.ts:1-4` |
| `relay-login` | 34 | `src/github-app/relay-login.ts:168` | config | session file (mode 600) through relay HTTP | direct (relay HTTP) | T2; message hint `src/github-app/relay-deliveries.ts:35`; no script |
| `issue-status` | 40 | `src/cli/commands/issue-status-cli.ts:228` | `gh` issue | `gh` label and comment; then `POST /api/rows/<id>/log` to the hub (`:204`) | direct, then HTTP report | T4; B (`{{issueStatus}}`, 16 template uses) |
| `audit` | 46 | `src/cli/commands/audit-cli.ts:133` | `gh`, T3 db, `picker.db` | stdout | direct | T1; L comment only (`install-audit-daily.sh:15`); no invoker |
| `audit-daily` | 52 | `src/cli/commands/audit-daily-cli.ts:156` | `gh`, T3 db, `picker.db`, verify records | digest comment on a GitHub issue | direct | T2; L (`install-audit-daily.sh:9`, plist) |
| `verify-daily` | 58 | `src/cli/commands/verify-daily-cli.ts:174` | repo checkout, built sandbox | `gh` issue, JSON record per repo | direct | T2; L (`install-verify-daily.sh:9,45`) |
| `epic-verify` | 64 | `src/cli/commands/epic-verify-cli.ts:122` | evidence file; with `--fix-clear <repo>`, the `fix-clear` result | `gh` label and comment | direct | T1; B (`verify-issue.md`, `{{epicVerify}}`) |
| `fix-clear` | 70 | `src/cli/commands/fix-clear-cli.ts:76` | hub `GET /api/rows` (bearer token), `gh pr list --state merged --base develop` | stdout; exit 0 clear or quiet day, 1 a clearable Fix row (not one gated on a person or the launch cap), 3 hub or `gh` unreachable | HTTP GET plus `gh` | T1; called in-process by `epic-verify --fix-clear` (`src/cli/commands/epic-verify-cli.ts:128`) |
| `repo-rename` | 76 | `src/cli/commands/repo-rename-cli.ts` (`runRepoRename`) | hub store (`hub.sqlite`), shared state store, registry file, config file | the same four, plus one `repo.rename` journal event | direct | docketship#3339 |
| `scorecard` | 395 | `src/cli/commands/scorecard-cli.ts:64` | the hub's `POST /api/scorecard:backfill` (the hub re-reads each open PR's commit authors and writes `prs` rows in its own process, then writes the scorecard's day rows for the `--since` window ending at `--until`) | stdout: `re-read N PRs, wrote N humanCommits`, then `wrote N day rows`; `--dry-run` prints `dry run: would re-read N PRs, 0 writes` and writes nothing; exit 0 done, 1 no hub configured or the hub did not answer, 2 usage, 3 a PR or repo not read | one hub HTTP write | T1; docketship#4094, #4095, #4162 |
| `rule` | 426 | `src/cli/commands/rule-cli.ts:28` | `src/templates/rules/<file>.md`, rendered with the brief's commands, owner and profile | stdout: the rule text; exit 0, or 2 for an unknown file or flag | direct | docketship#4271; `verify/features/agent-cli.md` |
| `digest` | 438 | `src/cli/commands/digest-cli.ts` (`runDigest`) | hub store (`hub.sqlite`) opened read-only: `scorecard_day`, `rows` by section, `ledger` launches since 00:00 UTC | stdout: the four autonomy rates today against the 14 days before, rows by section, launches since midnight; exit 0 printed, 1 store missing (names its path) or unreadable, 2 usage | none | docketship#4096 |
| `explain` | 88 | `src/cli/commands/explain-cli.ts:242` | `picker.db` read-only, ledger, T3 db, remote shells, page build id | stdout | direct plus HTTP GET to page | T2; error hints in `src/t3/t3-connect.ts:92`; no script |
| `mirror` | 94 | `src/cli/commands/mirror-sync-cli.ts:29` (wiring `commands.ts:93-99`) | `gh` | `hub.sqlite` (issues, PRs, meta, change log) | direct | T1; no script |
| `body-edit` | 40 | `src/cli/commands/body-edit-cli.ts` (`runBodyEdit`) | issue or PR body, read twice via `gh api repos/<repo>/issues/<n>` | the body, written with `-X PATCH` only when `updated_at` has not moved; stdout the URL, exit 1 after 3 moved tries, exit 2 on usage | direct | docketship#427; `verify/features/body-edit.md`; B (`rules/body-edits.md`) |
| `body-template` | 127 | `src/cli/commands/body-template-cli.ts:109` | templates dir, repo file via `gh` | stdout | direct | T1; B (`{{bodyTemplate}}`, 5 template uses) |
| `frame` | 133 | `src/frame/serve.ts:298` | polls the hub every 15 s (`src/frame/serve.ts:26`) | LAN HTTP server (0.0.0.0); `POST /autostart` forwarded to the hub | HTTP | T2; L (`install-frame.sh`, frame plist) |
| `frame-probe` | 138 | `src/frame/probe.ts:114` | none | LAN HTTP server (`GET /probe`) | none | T3; no script |
| `story` | 144 | `src/cli/commands/story-related-cli.ts:130` | `gh` | stdout | direct | T1; B (`{{storyRelated}}`, 4 template uses) |
| `verify-live` | 150 | `src/cli/commands/verify-live.ts:231` | page build id (HTTP GET), `gh`, journeys; `--sandbox`: a sandbox hub page (`sandbox up`, `sandbox down`) | stdout | direct plus HTTP GET | T4; B (`templates.ts:54`, `src/templates/briefs.ts:220`) |
| `done-check` | 158 | `src/done-check/done-check.ts:1461` | PR body, git checkout | commit status, PR comment, issue handoff | direct | T2; the agent runs `executeDoneCheck` in process (`packages/agent/src/check-runs.ts:10`); no script |
| `swarm` | 162 | `src/cli/commands/swarm-cli.ts:116` | `DOCKETSHIP_HUB_URL`, hub token | `POST <hub>/api/machines/{id}:journey` | HTTP (to the hub) | T1; no script |
| `doctor` | 168 | `src/cli/commands/doctor-cli.ts:131` | registry, config `repoAliases`, `gh`, hub store (`hub.sqlite`, when this machine has one) | registry and hub store rows (`--write`) | direct | T1; no script |
| `health` | 169 | `src/cli/commands/health-cli.ts` | the hub's `GET /api/system/health` (and `GET /api/system`); with no answer: the config's sqlite `stateStore` (read-only) and the relay's `GET <relay.url>/health` | stdout (one line per component, or `--json`) | HTTP (to the hub and the relay), direct (sqlite) | T1; no script; `tests/integration/health-cli.test.ts` |
| `request-times` | 173 | `src/cli/commands/request-times.ts:21` | a log file of `request:` lines (`src/core/request-timing.ts:16`) | stdout | none | T1; no script; no writer of `request:` lines in `src` or `packages` (the deleted bridge wrote them) |
| `raptor` | 179 | `src/cli/commands/raptor-cli.ts:48` | `git diff`, `git log -S` | stdout | direct | T1; B (`_work-rules.md`, `{{raptor}}`); SK1 (`issue-loop/SKILL.md:443`); K1 |
| `design` | 188 | `src/cli/commands/design-cli.ts:58` (`design judge`, `design render`, `design loop`) | PNGs in `<dir>`, `tests/fixtures/design/`, `config.json` (`designJudge`, `designLoop`) | `<name>.judge.json` beside each PNG; `render` writes the PNGs; `loop` rewrites the screen and keeps a change only when the scores rise | direct | T4; no script |
| `server-stop` | 215 | `src/cli/commands/server-stop-cli.ts:86` | `T3CODE_THREAD_ID`, `ps`, the hub's `GET /api/threads` and `GET /api/server-stop` | a watch file under `stateDir/server-stop`, a pid list in `~/.claude/reaper-keep`, a detached watcher that sends SIGTERM to the named pids when due | HTTP (to the hub), direct | T1; B (`rules/waiting.md`) |
| `tailnet` | 219 | `src/cli/commands/tailnet-recover-cli.ts:69` (`tailnet recover`) | `tailscale` status of studio and macbook | runs `tailscale up`, restarts Tailscale.app by captured pid, then one tailnet-serve pass, and stops at the first step after which both peers answer | direct | T1; no script |
| `t3-links` | 228 | `src/cli/commands/t3-links-cli.ts:72`, `src/cli/commands/t3-links-install.ts:69` (`t3-links install`) | `t3 environment list` | stdout, a notification with `--notify`; `install` writes the LaunchAgent `com.docketship.t3-links` | direct | T2; L (the plist `t3-links install` writes runs `t3-links --notify` daily) |
| `row-log` | 241 | `src/cli/commands/row-log-audit-cli.ts:191` | `picker.db` `row_log` read-only | stdout | direct | T1; no script |
| `metrics` | 247 | `src/cli/commands/metrics-paths-cli.ts:261` (`metrics paths`) | the row log's daily archive (`<stateDir>/row-log-archive`, or `--archive`); the hub journal's day files for run events (`<stateDir>/hub-journal`, or `--journal`); the config for the state directory when `--archive` is absent (`--config`); `--since`, `--until` and `--repo` narrow the entries; `--kind` picks story or epic paths | stdout: story paths, loops, time in state, thread hours and CI minutes per state, cut to `--top` paths, or one JSON object with `--json`; changes nothing | direct | T1; no script |
| `close-claimed-audit` | 259 | `src/cli/commands/close-claimed-audit-cli.ts:55` | the hub journal (`GET /api/journal?rule=close-claimed`), or a JSONL file with `--journal` | stdout; changes nothing | HTTP | T1 |
| `blocked-claims-audit` | 267 | `src/cli/commands/blocked-claims-audit-cli.ts:82` | T3's state db read-only; `gh api` (REST) issue and merged-PR lists | stdout; changes nothing | direct | T1 |
| `hook` | 273 | `src/hooks/hook-cli.ts:10` | stdin; `POST /api/limits/budget:turn` to the hub (goal-stop-cap, `src/budget/story-budget.ts:359`) | stdout, exit code | HTTP | T0 (tests import `ask-gate.ts` and `goal-stop-cap.ts`); H2 (`hooks/ask-gate.sh:12`, `hooks/goal-stop-cap.sh:12`) |
| `policy` | 271 | `src/cli/commands/policy-cli.ts:87` | config, registry, `gh` contents | stdout | direct | T1; B (`policyCommand`); K2 (`read-policy.sh`, `SKILL.md`); SK1 |
| `sandbox` | 277 | `src/sandbox/commands.ts:13` | temp state dir | child processes, `sandbox.json` | direct | T2; B1; `verify-daily` spawns it (`src/verify/daily-observe.ts:39`) |
| `drive` | 283 | `src/sandbox/commands.ts:21` | sandbox page (headless Chromium) | PNG, WebM, stdout | HTTP to the sandbox hub | T2; B1; `src/verify/daily-observe.ts:40` |
| `threads` | 289 | `src/cli/commands/threads-cli.ts:63` | T3 db, config, policy | stdout | direct | T1; no script |
| `bind` | 295 | `src/cli/commands/bind-cli.ts:56` | config (port) | `POST /api/rows/bindings` | HTTP | T1; C1 (`commands/next.md:12`); K2 (`tools/conductor/lib/next/bind.ts:36`) (deleted in chore/docketship-audit-cleanup) |
| `worktree-cleanup` | 301 | `src/cli/commands/worktree-cleanup-cli.ts:344` | T3 db, git worktrees | removes worktrees (`--apply`) | direct | T3; no script (`agent run --sweeps` runs `cleanupFinishedWorktrees` on a timer through `src/launch/worktree-sweeps.ts`) |
| `setup` | 335 | `src/cli/setup.ts:5`, `src/onboard/setup.ts:108` | `t3`, `tailscale`, `brew`, `claude` and `gh` probes, env file, config file, the hub and agent service files | `~/.config/docketship/env`, `config.json`, a launchd or systemd user unit each for the hub and the agent (launchd logs under `~/Library/Logs/docketship`), the owner password in the hub, `tailscale serve` after a yes, the skills links | direct | T0 (`tests/unit/setup.test.ts`, `tests/integration/setup-live.test.ts`); no script |
| `update` | 340 | `src/cli/update.ts:5`, `src/onboard/update.ts:38` | `npm`, `launchctl` or `systemctl`, the service files | the global `docketship` package; a restart of the hub and agent services | direct | T0 (`tests/unit/update.test.ts`); no script |
| `github-app` | 345 | `src/cli/github-app.ts:4`, `src/adapters/github-app-register.ts` | `git remote get-url origin`, `gh api user`, `api.github.com/app-manifests` | `~/.config/docketship/github-app.pem`, `~/.config/docketship/webhook-secret` (mode 0600), a loopback HTTP server for the manifest page | direct | T0 (`tests/unit/github-app-command.test.ts`, `tests/unit/register-github-app.test.ts`); no script |
| `hooks` | 351 | `src/cli/hooks.ts:8`, `src/hooks/install.ts:306` | `~/.claude/settings.json`, `~/.claude/hooks`, the hooks manifest | the settings file (a diff first, a timestamped backup, groups inserted or deleted), links in `~/.claude/hooks`, `~/.local/state/docketship/hooks-install.json` | direct | T0 (`tests/integration/hooks-install.test.ts`, `tests/unit/hooks-settings.test.ts`); no script |
| `skills` | 356 | `src/cli/skills.ts:8`, `src/skills/install.ts` | `~/.claude/skills`, `~/.claude/CLAUDE.md`, the skills manifest | symlinks the one shipped `docketship` skill, removes the two retired skill links an older install recorded, adds a marked docketship block to `~/.claude/CLAUDE.md`, writes the manifest; `skills instructions` prints the block body for a repo's `AGENTS.md` (the `--with-commands` flag and the three slash commands were deleted in chore/docketship-audit-cleanup) | direct | T0 (`tests/integration/skills-install.test.ts`); no script |
| `uninstall` | 362 | `src/cli/uninstall.ts:9`, `src/onboard/uninstall.ts:65` | the launchd plists (systemd units), `~/.claude/skills`, `tailscale serve status`, the env file's hub URL | `launchctl bootout`, `tailscale serve --https=<port> off`, removes the plists, hook entries, skills, the slash-command copies the skills manifest records and (`--purge`) the config and state directories | direct | T0 (`tests/integration/uninstall.test.ts`); no script |
| `join` | 367 | `src/cli/join.ts:7`, `src/onboard/join.ts:26` | a pairing code, the hub's `POST /pair/redeem`, `t3` CLI, env file | `~/.config/docketship/env`, a launchd or systemd user unit for the agent | HTTP (hub) plus direct | T0 (`tests/unit/join.test.ts`, `tests/integration/hub/join-hub.test.ts`); no script |
| `brief` | 372 | `src/cli/commands/brief-cli.ts:16` | the thread's `## For the owner` file; `gh pr view` for the head sha | a marked comment on the PR or issue (`gh api POST`) | direct | B (`{{brief}}`, in the contract and the review briefs) |
| `run` | 378 | `src/cli/commands/run-cli.ts:1` | the Run step's JSON file; the needs-you rows from the hub (`backfill`) | a marked Run comment on the PR or issue (`gh api POST`); one text press per card (`backfill --apply`) | direct plus HTTP | B (`{{run}}`, in the contract) |
| `card-audit` | 374 | `src/cli/commands/card-audit-cli.ts` (`cardAuditMain`) | the hub's `GET /api/rows` (bearer token) and its Needs page in headless Chromium; `grade` reads a run directory and, with `--vision`, calls Claude | `<stateDir>/card-audit/<run-id>/`: screenshots, DOM records, `row.json`, `run.json`, `report.json`, `report.html`; `vision-cache/` | direct, plus HTTP GET to the hub | T2; no script |

Totals: 52 subcommands. The counts below were taken when `serve` was a command and are not recounted for `hub`, `agent`, `gh`, `gh-token`, `state`, `design`, `tailnet` and `t3-links`; the 52 subcommands and the 52 table rows are counted from `src/cli/commands.ts` (below). Handler module imported by at least one test: 42 (of 52; the 10 without one are `init`, `hook`, `sandbox`, `drive`, `hub`, `agent`, `gh`, `gh-token`, `hooks`, `skills`). Subcommands with no invoker beyond tests, docs and hint strings (no script, hook, launchd job, skill, brief, tool or in-process hub or agent call): 11 (`init`, `relay-login`, `audit`, `explain`, `mirror`, `frame-probe`, `swarm`, `request-times`, `row-log`, `threads`, `worktree-cleanup`); `doctor` left the list because `.github/workflows/clean-mac.yml:60` runs `docketship doctor --offline`. Subcommands with no invoker of any kind: 0.

## Tests

| Test | Boundary or internal |
|---|---|
| `tests/unit/cli.test.ts`, `cli-args.test.ts`, `cli-help-hidden.test.ts`, `cli-unknown-subcommand.test.ts`, `cli-usage-prefix.test.ts`, `cli-unknown-flag.test.ts` | Router boundary: `parseArgs`, `main`, help text, and the exit-1 path for an unknown flag. Keep. |
| `tests/integration/cli-bundle.test.ts` (4 cases) | Bundles with tsup and checks the `templates/` copy. Boundary. Keep. |
| Handlers | Each handler has its own integration or unit test with injected `Io`; see the Invokers column (T counts). `hook-cli.ts` has no importing test. |

## Lean-down

| Candidate | Evidence |
|---|---|
| `frame-probe` (`src/frame/probe.ts`, 126 lines) | FRAME-1 probe of one device (Android 6 WebView); 3 test files; no script. |
| `row-log` (222 lines) | 1 integration test; no script. |
| `swarm` | Draft spec (`reqts/swarm.md:3`); 2 test files; no script. |
| `hook` usage string | `src/cli/commands.ts:278` omits `ask-gate`; fix the string. |
| `knip` | `pnpm lint` (which runs knip) exits clean this session, so none of the above is flagged as unused; they are reachable through `COMMANDS`. |

## Questions for the owner

- Should an unknown subcommand exit 1 (today it prints help and exits 0, `src/cli.ts:17-18`)?
- Which of the 12 no-invoker subcommands still have a user?
- Should handler files move under `src/cli/` or stay beside their feature?
