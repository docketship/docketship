# Configuration

Docketship reads its settings from a few JSON files in `~/.config/docketship/`, from a repo policy file, and from environment variables; `docketship setup` writes the ones you need, so most installs never open one. The three `config.json` keys you might edit are `default` (the model and permission mode a new thread starts with), `projects` (the same settings for one repo) and `maxThreads` (how many threads run at once). Every other key switches on a feature you add later or moves a path.

Terms used below. The hub is the Docketship server on your always-on machine; it holds the work state and serves the dashboard. An agent is the small Docketship process on each machine that runs threads and reports to the hub. A relay is an optional service that forwards GitHub webhooks to the hub (see [relay.md](relay.md)). Repo policy is the set of per-repo rules (risk level, auto-merge, approvals, autostart) described in "Repo policy" below.

## File locations

| Path | What it holds |
|---|---|
| `~/.config/docketship/config.json` | The main config file. |
| `~/.config/docketship/env` | The env file: `KEY=VALUE` lines read by the hub, the agent, and the CLI. |
| `~/.config/docketship/projects.json` | The project registry, one entry per repo (`registryPath`). |
| `~/.config/docketship/local.json` | This machine's personal settings: checkout directories and saved views (`localConfigPath`). |
| `~/.config/docketship/prefs.json` | Dashboard preferences (`prefsPath`). |
| `~/.config/docketship/templates/` | Your own copies of the briefs Docketship sends to threads (`templatesDir`). |
| `~/.config/docketship/github-app.pem` | The private key of your optional GitHub App (`githubApp.privateKeyPath`). |
| `~/.config/docketship/hub/relay-session` | The hub's relay login session (`docketship hub relay-login`). |
| `~/.local/state/docketship/` | The state directory (`stateDir`): `hub-state.sqlite`, `hub.sqlite`, `hub-journal/`, and `clones/`. |
| `.github/docketship.yml` in each repo | That repo's committed policy overrides. |

The config directory is fixed at `~/.config/docketship`; no environment variable moves it. Commands that accept `--config <path>` read a different `config.json`.

## Which setting wins

| Case | Winner | Source |
|---|---|---|
| A variable is set in the process environment and in the env file | The process environment, when its value is not empty. | `withEnvFile` in `src/config/env-file.ts` |
| `DOCKETSHIP_API_TOKEN` and `DOCKETSHIP_HUB_TOKEN` are both set | `DOCKETSHIP_API_TOKEN` | `hubSettings` in `src/config/env-file.ts` |
| `stateStore.url` and `DOCKETSHIP_STATE_URL` are both set | `stateStore.url`. The hub's own `--state-url` flag beats both. | `serveLive` in `packages/hub/src/serve-live.ts`; `src/cli/commands/state-copy-cli.ts` |
| `relay` in the config and `DOCKETSHIP_RELAY_URL` with `DOCKETSHIP_RELAY_CLIENT_ID` | The config block. The two variables only fill in the `relay` block when `docketship setup` first writes `config.json`. | `writeMachineConfig` in `src/onboard/steps.ts` |
| A policy key set in several places | The last layer: package default, workspace default config, `projects.json` entry, then `.github/docketship.yml`. | `resolvePolicy` in `src/policy/resolver.ts` |
| A Sentry DSN in `DOCKETSHIP_SENTRY_DSN` and a DSN built into the page | The variable. | `packages/hub/src/serve-live.ts`, `src/page/main.tsx` |

An environment variable that names a command (the "Thread helper commands" table) replaces the built-in command whole. A key with no variable, such as `port`, has only the config file.

## config.json

`docketship setup` writes `config.json` only when the file is absent. It writes `t3Url`, `owner`, `registryPath`, `default`, `checkoutRoots` and `maxThreads` (the last two when you answered), and `relay` (only when both relay variables are set). When you give the hub an HTTPS address, setup then sets `hub.origin` and leaves every other key as it is. `setup --hub-only` sets `hubOnly` the same way. The file must be valid JSON. The top level ignores unknown keys; the blocks marked "strict" below reject them.

A minimal file, adapted from `config.example.json`:

```json
{
  "t3Url": "http://127.0.0.1:3773",
  "owner": { "login": "your-github-login", "name": "Your Name" },
  "default": {
    "modelSelection": { "instanceId": "claudeAgent", "model": "claude-sonnet-4-6" },
    "runtimeMode": "approval-required",
    "interactionMode": "default"
  }
}
```

### Top-level keys

| Key | Type | Default | What it does |
|---|---|---|---|
| `t3Url` | URL | required | Address of the T3 Code server on this Mac. |
| `owner` | object | read from `gh api user` at boot | The person this install works for; briefs and page text use `owner.name`. See "owner". |
| `askGate` | object (strict) | none | Extra words that make a question need a `HIGH:` header. See "askGate". |
| `environments` | array | none | Other Macs running T3 Code. See "environments". |
| `t3Connect` | object | none | A T3 Connect account whose linked machines are read too. See "t3Connect". |
| `localLabel` | string | `This machine` | The name this Mac shows on thread buttons when `environments` exist; also the machine a Run step names when its comment names none. |
| `t3Origins` | array of strings | the T3 frame origins `null` and `t3code://app` | Origins that the hub's `/api/t3-theme-report` route answers CORS for. |
| `hub` | object (strict) | none | The hub's own address. See "hub". |
| `hubOnly` | boolean | false | `true` on a machine that runs the hub and no agent. `docketship setup --hub-only` sets it; the hub's setup page then shows this machine as HUB ONLY · NO AGENT and puts the pairing step first. A plain `docketship setup` sets it back to `false` once T3 Code and Claude Code are on PATH and it installs the agent. |
| `port` | integer 0 to 65535 | `8977` | The hub's default port. The tailnet access check reads it. |
| `prefsPath` | string | `~/.config/docketship/prefs.json` | File for dashboard preferences. The hub also reads an `env` file from the same directory for OpenRouter keys. |
| `templatesDir` | string | `templates/` in the config directory | Where your own copies of the brief templates live (`<action>.md`). |
| `registryPath` | string | none for most commands; the hub uses `~/.config/docketship/projects.json` | The project registry file. A path that does not exist reads as no registry. |
| `localConfigPath` | string | `~/.config/docketship/local.json` | This machine's personal settings file. |
| `defaultConfigPath` | string | none | A workspace default config file (see "Workspace default config"). |
| `stateDir` | string | `~/.local/state/docketship` | Where `hub-state.sqlite`, `hub.sqlite`, `hub-journal/`, and `clones/` live. |
| `default` | object | required | Thread settings for a new thread. See "Thread settings". |
| `projects` | object | `{}` | Thread settings per repo, keyed by checkout path. See "Thread settings". |
| `providers` | array | `[]` | The models you can pick, per provider instance. See "providers". T3's own provider cache replaces this list when the cache is not empty. |
| `archiveQuietThreads` | boolean | not set; nothing is archived | `true` archives, in T3, a thread docketship settled with no open question, so it leaves the project list. |
| `checkoutRoots` | array of strings, at least one | not set; setup scans `Sites`, `code`, `src`, `dev`, `projects` and `work` under `~/` | Directories where this Mac keeps git checkouts; setup records the answer. |
| `maxThreads` | positive integer | not set | The cap on threads running at once, as setup records it. The hub's launch step queues a start at the cap. |
| `maxConcurrentChecks` | positive integer | `2` | The most Done-when checks this machine's agent runs at once. A check over the cap waits for a free slot; its time limit still counts while it waits. |
| `modelSelect` | object | none | Rules for the Auto model pick. See "modelSelect". |
| `openrouter` | object (strict) | none | The weekly OpenRouter allowance. See "openrouter". |
| `answerPass` | object (strict) | none; every question reaches you | A command that answers routine thread questions. See "Command blocks". |
| `clearDay` | object (strict): `repo` (`owner/repo`), `epic` (issue number) | none; the hub records nothing | The repo and epic the hub posts the clear-day result on. See "Clear days" in `concepts.md`. |
| `curator` | object (strict) | none; no settled thread proposes lessons | A command that reads one settled thread's PR facts and prints lessons to propose. See "Command blocks". |
| `leakDenylistPeer` | string (an `ssh` host) | not set; no comparison | `docketship audit-daily` reads `~/.config/docketship/leak-denylist.txt` on this host over `ssh -o BatchMode=yes` and adds a `## Leak denylists` line to its digest: `match`, `split` with both sha256 values, or `not compared` with the reason. No term is printed. A host name that holds a term is withheld. |
| `designJudge` | object (strict) | built-in `claude -p` command with Read access on the screenshot directory | The command `docketship design judge` runs. See "Command blocks". |
| `designLoop` | object (strict) | built-in `claude -p` command with edit tools | The command `docketship design loop` runs. See "Command blocks". |
| `t3CacheDir` | string | `~/.t3/caches` | Where docketship reads T3's provider cache. |
| `allowedHosts` | array of strings | `[]` | Host names the loopback guard also accepts, for example a Tailscale `serve` name. Tailnet names only; never a Funnel name. |
| `workGraph` | boolean | `true` | Reserved for compatibility; ignored at runtime. |
| `reconcileMinutes` | positive number | 15 | Reserved for compatibility; ignored at runtime. |
| `githubApp` | object | none | Your GitHub App. See "githubApp". |
| `relay` | object | none | Your relay. See "relay". |
| `usage` | object (strict) | none | Display names for usage readings. See "usage". |
| `audits` | object (strict) | none | Bands of the audit scores whose drift launches an audit thread. See "audits". |
| `stateStore` | object | none | The shared state store. See "stateStore". |
| `repoAliases` | array of `{ from, to }` | none | Repos you renamed on GitHub, written by `docketship repo-rename`. A thread started under the old name still binds to its story under the new one. |

### owner

| Key | Type | Default | What it does |
|---|---|---|---|
| `owner.login` | string | none | Your GitHub login. |
| `owner.name` | string | none | The name briefs and page text use for you. |

With no `owner`, the hub and the local tools read your login from `gh api user` at boot (`resolveOwner` in `src/core/owner.ts`) and use your GitHub display name, or the login when the account has no name.

### askGate

| Key | Type | Default | What it does |
|---|---|---|---|
| `askGate.triggers` | array of strings | `[]` | Words or phrases (for example `pulumi up` or `prod`) that make a question a Tier 2 decision. The `ask-gate` hook then requires the question's header to start with `HIGH:` (`src/hooks/ask-gate.ts`). |

### hub

| Key | Type | Default | What it does |
|---|---|---|---|
| `hub.origin` | string | none | What a browser shows in its address bar for the hub, for example `https://hub.example.com:8977`. It must be an `https` origin with no path and no trailing slash. Its host name becomes the passkey relying-party ID, and a passkey registers and signs in against this origin alone. Unset: the hub offers the password only. |

### environments

Each entry describes one remote T3 Code environment. The local one (`t3Url`) has the id `local`; no entry may use that id, and ids are unique.

| Key | Type | Default | What it does |
|---|---|---|---|
| `id` | string, `[a-z0-9-]+` | required | Short name of the machine. |
| `label` | string | required | The name shown on thread buttons. |
| `t3Url` | URL | required | That machine's T3 server address. |
| `tokenEnv` | string | required | Name of the environment variable that holds the machine's T3 token. Docketship reads the token from the variable, never from the file. An entry whose variable is unset or empty is skipped with one warning. |
| `instanceMap` | object of strings | none | Maps a provider instance id that docketship chose to the id that machine's T3 uses. An id with no entry passes through. |

### t3Connect

| Key | Type | Default | What it does |
|---|---|---|---|
| `t3Connect.origin` | URL | `https://relay.t3.codes` | The T3 Connect service's origin. |
| `t3Connect.accessTokenEnv` | string | required | Name of the variable holding the access token. |
| `t3Connect.dpopKeyEnv` | string | required | Name of the variable holding the ES256 private key as a JWK in JSON. |

### Thread settings

`default` and every value of `projects` share one shape. `projects` is keyed by a repo's checkout path; a repo with no entry uses `default`.

| Key | Type | Default | What it does |
|---|---|---|---|
| `modelSelection.instanceId` | string | required | The T3 provider instance, for example `claudeAgent`. |
| `modelSelection.model` | string | required | The model id. |
| `modelSelection.options` | array of `{ id, value }` | none | Reasoning level. Accepted on a launch override; the config default does not carry it. |
| `runtimeMode` | `approval-required`, `auto-accept-edits`, `auto` or `full-access` | required | The permission mode of a new thread. |
| `interactionMode` | `default` or `plan` | required | Whether a new thread starts in plan mode. |
| `baseBranch` | string | none; resolves `origin/develop`, then local `develop`, then `origin/HEAD`, then the checkout's current branch | The branch a new thread's worktree starts from. |

### providers

Each entry lists one provider instance and its models.

| Key | Type | Default | What it does |
|---|---|---|---|
| `instanceId` | string | required | The T3 provider instance id. |
| `label` | string | required | The name shown in the UI. |
| `models[].model` | string | required | The model id. At least one model per instance. |
| `models[].label` | string | required | The name shown in the UI. |
| `models[].reasoning.optionId` | string | none | The option key a launch sends (`effort` on `claudeAgent`, `variant` on `opencode`). |
| `models[].reasoning.levels[]` | `{ id, label }` | none | The reasoning levels in T3's order. |
| `models[].reasoning.defaultLevel` | string | none | The level used when none is chosen. |

With no `providers`, docketship accepts any model selection. With a list, a start request naming an unknown instance, model or reasoning level fails with a message that names the bad value (`validateModelSelection` in `src/config/config.ts`).

### modelSelect

The Auto model pick; the Settings page saves the same shape to `model-select.json`.

| Key | Type | Default | What it does |
|---|---|---|---|
| `modelSelect.threshold` | number 0 to 100 | 70 (schema comment) | The 7-day usage percent at which the active Claude account stops keeping the Claude lane open. |
| `modelSelect.overflow` | boolean | not set | `true` lets Auto use the OpenRouter lane (opencode) when no Claude account has room. |
| `modelSelect.accounts` | object of strings | derived from each T3 instance's `auth.email` | Maps a claude-swap account email to a T3 instance id. |
| `modelSelect.table` | object | built-in table | Replaces cells of the tier by lane table. Tiers: `menial`, `daily`, `deep`. Lanes: `claude`, `openrouter`. Each cell is `{ instanceId, model, options? }`. |

### openrouter

| Key | Type | Default | What it does |
|---|---|---|---|
| `openrouter.weeklyAllowanceUsd` | positive number | none | The weekly allowance in US dollars for an OpenRouter key that reports no weekly limit of its own. A key that reports one uses that. |
| `openrouter.weekStarts` | `sunday` to `saturday` | `monday` | The weekday the week starts, at 00:00 local time. |

### Command blocks

`answerPass`, `curator`, `designJudge` and `designLoop` share one shape.

| Key | Type | Default | What it does |
|---|---|---|---|
| `command` | array of strings, at least one | see the top-level table | The program and its arguments. Docketship writes a brief to its standard input. |
| `timeoutMs` | positive integer | none | How long the command may run. |

For `answerPass`, the hub sends the question brief on stdin and reads one JSON decision from stdout (for example `["claude", "-p", "--model", "claude-sonnet-4-6"]`). For `curator`, the hub runs the command once per settled thread that has a review comment or failing check and reads one JSON object with `add` and `harmed` from stdout; a hub without `curator.command` prints `curator: off` at startup. For `designJudge`, the command runs once per persona and screenshot and prints one JSON verdict. For `designLoop`, the command runs once per round in the checkout and edits the repo's source.

### githubApp

| Key | Type | Default | What it does |
|---|---|---|---|
| `githubApp.appId` | positive integer | required | The App id from your GitHub App's settings page. |
| `githubApp.privateKeyPath` | string | `~/.config/docketship/github-app.pem` | The App's private key file. |

This block is optional. When omitted, the hub polls tracked repos every 15 minutes through your signed-in `gh` login. Registering an App (`docketship github-app register`) adds this block automatically and gives the hub read-only App tokens with higher API rate limits.

### relay

| Key | Type | Default | What it does |
|---|---|---|---|
| `relay.url` | URL | required | Address of your relay. |
| `relay.clientId` | string | required | Your GitHub App's client id. |
| `relay.sessionPath` | string | `~/.config/docketship/hub/relay-session` | Where `docketship hub relay-login` saves the hub's relay session. |

### usage

| Key | Type | Default | What it does |
|---|---|---|---|
| `usage.aliases` | object of strings | `{}` | Maps an account key (a 16-character hex id) to the display name its usage readings carry instead of `Account N`. The hub reads it; an agent does not. |

### audits

An audit score that is worse than its baseline (the median of the 30 days before the last three nights) by more than its band on each of three nights in a row launches that audit's thread for the repo, within the launch limits in `reqts/audit-scores.md`. The hub reads this key; the web UI does not edit it.

| Key | Type | Default | What it does |
|---|---|---|---|
| `audits.bands.<metric>.percent` | number above 0 | 20 | How many percent of the baseline the score must be worse by. `<metric>` is `ci-median`, `ci-unrelated-failure`, `open-items` or `idle-items`. |
| `audits.bands.<metric>.minAbsolute` | number 0 or more | 30 for `ci-median` (seconds), 0.05 for `ci-unrelated-failure` (a 0 to 1 share), 5 for the two item counts | The least change in the metric's own unit that counts, so a small score cannot drift on noise. The band is the larger of the percent and this number. |

Private rules for the launched threads (cloud profiles to avoid, machine names, history paths) go in `~/.config/docketship/audits/rules.md`. The hub appends that file's text to the end of every audit brief and appends nothing when the file does not exist.

### stateStore

| Key | Type | Default | What it does |
|---|---|---|---|
| `stateStore.url` | string | none | Custom SQLite path for the state store (`sqlite:<path>`), or `memory:` for tests. Do not paste secrets or private paths into public issues. |

## projects.json

`projects.json` is a JSON array with one entry per repo (`readRegistry` in `src/config/registry.ts`). `docketship setup` creates it and the setup page adds repos to it. An entry with no string `name` is skipped with a message on stderr; a value of the wrong type for most keys is ignored, and the key's default applies.

| Key | Type | Default | What it does |
|---|---|---|---|
| `name` | string | required | The repo name. |
| `dir` | string | none | The checkout path. `local.json` overrides it. When no checkout exists on this Mac, docketship clones the repo under `<stateDir>/clones/`. |
| `short` | string | none | A short name for the repo. |
| `tracker` | string | none | `github <owner>/<repo>`: where the repo's issues live. |
| `write_epic_ids` | boolean | `false` | `true` lets the hub store an epic's short code as the `id:` line of the epic's body. |
| `cloud_profile` | string | none | An AWS CLI profile name. The nightly status review reads that account's month-to-date spend (read-only, through Cost Explorer) and records it as the repo's `cloud-cost` score. A repo without it gets no `cloud-cost` row. |
| `risk`, `story_default`, `stale_after`, `epic_stale_after`, `stall_limit`, `merge_window`, `auto_merge`, `scope_risk`, `merge_hold`, `autostart`, `approval_labels`, `holds`, `answer_pass`, `trusted_authors`, `fix` | see "Repo policy" | see "Repo policy" | The repo policy keys. A key the entry leaves out takes the workspace default config's value. |

## Repo policy

Repo policy is a set of keys that decide how docketship treats one repo's work. The same keys can sit in a `projects.json` entry, in the workspace default config (under `policy`) and in `.github/docketship.yml` in the repo. Each key takes the last layer that sets it: package default, workspace default config, `projects.json` entry, then `.github/docketship.yml` (`resolvePolicy` in `src/policy/resolver.ts`). The one exception is `merge_hold`, where the repo file adds its patterns to the lower layers' patterns and never removes one.

The hub reads `.github/docketship.yml` through the GitHub contents API, so no clone is needed. A repo with no file is checked again after 10 minutes. The file is YAML and the schema is strict: an unknown key or a bad value makes the whole file invalid, and the hub keeps the reason (`src/policy/repo-file.ts`).

| Key | Type | Default | What it does |
|---|---|---|---|
| `risk` | `low`, `some` or `high` | `low` | The repo's risk level. A `high` scope risk keeps a finished story with you instead of closing it, and `risk` gates whether a story starts `proposed`. |
| `story_default` | `active` or `proposed` | none | Overrides what `risk` implies for every new story in the repo. |
| `auto_merge` | boolean | `false` | `true` lets a story PR merge itself when its checks pass and no hold applies. |
| `scope_risk.story` | `low`, `some` or `high` | none | Overrides `risk` for a story's PR. |
| `merge_hold.hold` | array of strings | `[]` | Regular expressions, matched case-insensitively against a story's title. A match keeps the finished story with you instead of closing it (`closeHold` in `src/core/facts.ts`). |
| `merge_hold.hold_paths` | array of strings | `[]` | File path globs. A PR that touches a match is a merge hold: the card offers Merge, Start review and Close PR, and Merge is enabled only while CI is green (`src/core/decision.ts`). |
| `merge_hold.labels` | array of strings | `[]` | A story carrying one of these labels stays with you instead of closing, and a PR that closes such a story waits for you. |
| `merge_window` | `0`, `<n>h` or `<n>d` | `6h` | How long an auto-merge PR waits after it opens. `0` merges as soon as checks pass. An unreadable value reads as `6h` with a warning. |
| `stale_after` | `<n>d` or `<n>h` | `3d` | How long a ready, needs-input or blocked story may go unconfirmed before it reads `stale`. |
| `epic_stale_after` | `<n>d` or `<n>h` | `14d` | How long an active epic may go without progress before it reads `stale`. |
| `stall_limit` | `<n>m` | `30m` | How long a running thread may go quiet before it reads `likely stalled`. |
| `autostart.max` | positive integer | none; autostart is off | The hub starts ready stories itself, up to this many running threads in the repo. |
| `autostart.labels` | array of strings | `["approved"]` | Labels that must all sit on the issue. An empty list `[]` starts any ready story. |
| `approval_labels` | array of strings | `risk/security`, `risk/irreversible`, `compliance/*`, `needs-decision` | A story with one of these labels waits for approval even under `story_default: active`. An entry ending in `/*` matches a prefix. |
| `holds` | array of `{ labels, unless?, waiting_on }` | none | A story with any of `labels` and without the `unless` label waits on `waiting_on` (an outside reviewer) and never starts. |
| `answer_pass.owner_only` | array of strings | the built-in list (`OWNER_ONLY_DEFAULT` in `src/core/answer-pass.ts`) | Kinds of question the answer pass never answers, so they reach you. A kind name or a phrase. |
| `trusted_authors` | array of strings | none | GitHub logins trusted to file a story beside the repo owner and the GitHub associations OWNER, MEMBER and COLLABORATOR. A story from anyone else is held until a trusted login adds `approved`. |
| `fix.skip_checks` | array of strings | `moscow-review`, `hygiene`, `comment-present`, `gate` | Failing check names a Fix thread cannot clear (a label or comment a person adds), matched case-insensitively. A red head whose failing checks are all listed gets no Fix thread and reads `Waiting on <reviewer>`. `[]` turns the skip off. |
| `tracker` | string | none | `github <owner>/<repo>`. |
| `approvals` | array of gate objects | none | Deterministic approval gates routed to external teams or reviewers (for example design or product sign-off). Each gate defines `id`, `when_hint`, `when` (`stage: story\|pr`, `paths`, `labels`), `reviewers`, `cleared_by` (`approval`, `label:<name>`, or `comment`), and optional `nudge_after` and `reviewer_labels` (login to the `when.labels` entry that waits on it; a reply from that login removes the label, adds `needs-review` and wakes the story's thread). A repo file can add new gate ids and tighten existing gates, never weaken lower-layer gates. |
| `journeys` | object | none | Configures a repo's end-to-end journey verification (`features_dir`, `runner`, `flux_ctl_repos`: the `owner/name` repos whose `journey:` items `done-check` runs through their own `scripts/flux-ctl`, read from the default-branch repo file). |
| `merge_batch` | `{ max }` | none | Enables the opt-in Merge Lane to batch-test and bisect up to `max` green PRs together on a candidate branch before updating the base branch. |
| `checks` | `{ batch }` | none | Check names the Merge Lane waits on when testing a candidate batch. |
| `promotion_branch` | string | none | Base branch for promotion PRs (such as `main`); promotion PRs always wait for explicit human approval. |
| `after_pr` | `checks`, `ai-review` or `none` | `checks` | What a thread waits for after opening a PR: `checks` waits for CI, `ai-review` holds the PR until an AI pass clears it, `none` skips the CI wait. Any other value logs a warning and uses `checks`. |
| `review_standard` | string | none | Optional review checklist guidance included in briefs. |
| `reviewer_nudge` | boolean | `true` | Nudges reviewers on held PRs when configured. |
| `verify` | object | none | Optional verification gate checked before closing a story. |
| `pre_merge` | object | none | Optional pre-merge check configuration. |
| `done_check.item_limit` | `<n>m` | `10m` | In `.github/docketship.yml` on the default branch only: the limit on each `done-check` item in this repo. A PR body's `Done-check item limit:` line and `--item-timeout` win over it, and the hub's 25-minute run limit caps it. |
| `merge_freeze` | boolean or window | none | Pauses automatic merges while active. |
| `sandbox` | string | `none` | Sandbox verification mode for the repo. |
| `lesson_promote_after` | duration | none | Delay before promoting curated lessons. |
| `merge_method` | object | squash | In `.github/docketship.yml` only: `gh pr merge` method (`merge`, `squash`, or `rebase`) per base branch. Base branches with a GitHub Merge Queue use `gh pr merge --auto`. |
| `recurring` | array of entries | none | In `.github/docketship.yml` only: scheduled recurring stories. Each entry defines `id` (lowercase slug for label `recurring:<id>`), `cron` (five UTC fields), `title`, optional `labels`, and `body` (must include `## Done when`). |

A `.github/docketship.yml` example:

```yaml
# Merge a story PR as soon as its checks pass.
merge_window: '0'
# Start up to two ready stories at a time, with no approval label.
autostart:
  max: 2
  labels: []
trusted_authors:
  - your-github-login
# File a story every Monday at 09:00 UTC unless the last one is still open.
recurring:
  - id: dep-audit
    cron: '0 9 * * 1'
    title: 'Weekly dependency audit'
    labels: [maintenance]
    body: |
      Audit direct dependencies.

      ## Done when

      - cmd: `pnpm audit` prints no vulnerabilities
```

## Preview servers

A thread that starts a preview or dev server runs `docketship server-stop --pid <pid>` once the server is up. The command starts a detached watcher and returns. The watcher stops the server once the thread has been quiet long enough; time while the thread works does not count.

The owner sets two limits on the Settings page, in the "Preview servers" card. The setting lives in the shared prefs under `settings:server-stop`, and `POST /api/server-stop:save` writes it.

| Limit | Field | Default | Range |
|---|---|---|---|
| Ordinary threads | `minutes` | 15 | 1 to 1440 |
| Pinned threads | `pinnedHours` | `null` (never) | 1 to 720, or `null` |

The watcher reads the thread and both limits from the hub each minute, so a pin, an unpin or a new limit applies to a server that already runs. It stops nothing while the hub does not answer. It signals a pid only while that pid still has the start time and command it had when the watcher was armed. While it runs, a file in `~/.claude/reaper-keep` (or `CLAUDE_REAPER_KEEP_DIR`) lists the server and the watcher, so a session cleanup hook that reads that directory leaves both alone.

## Daily status review

The hub can run one review a day across every registered repo. It cleans up what it can, files a docketship story for a problem that keeps coming back, and asks the owner only what neither can settle. The review is off by default. The owner turns it on and sets its time of day (UTC) on the Settings page, in the Autostart section's "Daily status review" card. The setting lives in the shared prefs under `settings:status-review` as `{ "enabled": true, "time": "09:00" }`, and `POST /api/status-review:save` writes it. A `repairs` object stored by an earlier build is ignored.

The `/nightly` page says what each of the last seven reviews did, in plain words with links. It has no buttons: nothing on it waits for the owner.

The report lists eleven kinds of stall, each by subject key with the hub verb or owner step that clears it. The last five compare agent threads with rows and issues; a thread entry also carries the `threadId` and the `repair` the hub would make (`settle` or `restart`); a `stale-review` entry carries `repair: review` and the `headSha` it names:

| Kind | What it reports |
|---|---|
| `owner-blocker` | An open story that waits on the owner (a `needs-decision` label, a `## Parked` bullet, or a needs-you row) and holds two or more open stories through `blocked_by` links, with the count of stories it holds. |
| `stale-review` | An open PR that fails `moscow-review` while its newest `<!-- docketship:reviewed <sha> -->` comment names a sha other than its head. |
| `checks-disagree` | A PR row that reads "checks failing" while every check on its head passes on GitHub. |
| `ready-no-thread` | A ready story with no thread whose issue has not changed for more than 24 hours, and that the hub has no reason for (`readyNote` in `src/core/story-state.ts` is null). A story that waits for a slot, or whose repo has autostart off, is not listed. |
| `needs-approval` | A ready story, idle as long, whose repo starts only stories labeled `approved`. |
| `start-failed` | A row whose launch failed, for any reason but a disabled provider instance. Repair: `retry`. |
| `thread-outlives-subject` | An unsettled thread whose story is closed, or whose PR is merged. Repair: `settle`. |
| `thread-superseded` | An unsettled thread on an open story whose row now carries a newer thread. Repair: `settle`. |
| `thread-ended-silent` | An open story row whose thread ended with no outcome (no report, no `WAITING ON` line, no question). Repair: `restart`. |
| `owner-step-waiting` | A needs-you story row that has waited on the owner for more than 3 days, counted from the thread's last word when the wait ended in one, else from the issue's last change. No repair; the owner step clears it. |
| `after-merge-step` | A story whose merged PR left an after-merge step: an unanswered post-merge question in a closed story's `## Parked`, an unaccepted `owner:` item after the merge, or a thread whose newest message names the step. No repair; the owner step clears it, and the story's threads are not listed for settling. |

A thread entry never lists a thread the owner may hold: a pinned thread, a "Do not settle" thread, a thread with a run, a streaming message, an open subagent or an open question, a thread the owner started (no launch record for the thread, or a launch autostart did not press) or typed in (including a server-sent user message that no hub record names), a thread opened or visited in the last 24 hours, and a thread whose facts the hub could not read (owner typing unknown, server-sent messages not listed, or a failed environment read). A thread of a story with an open PR that names it is not listed either.

The hub writes one `status-review` automation record per due day, keyed by the due instant, under the effect claim `effect:status-review:report:<dueAt>`, so two hubs write one report. `GET /api/status-review` lists the newest seven reports. A hub that was down across several due days reports for the newest one only. The review closes no issue and merges no PR.

### Repairs

Every review makes these repairs:

| Repair | Case | What the hub sends |
|---|---|---|
| `settleFinished` | A `thread-outlives-subject` entry. | A `settle` of the thread under the `settle-closed` rule, which the agent refuses for a thread the owner opened in the last day. |
| `settleReplaced` | A `thread-superseded` entry. | A `settle` of the older thread under the `settle-superseded` rule. |
| `restartReview` | A `stale-review` entry. | The Review press of the PR row, which starts a review on the current head. |
| `retryStart` | A `start-failed` entry. | The Retry press of the row. |

The two settles and the review run through the hub's heal path (`packages/hub/src/heal.ts`): one repair per subject and cause per 24 hours, with a `heal:<invariant>` record written before the send. A Retry writes a `heal:status-review-retry-start` record stamped with the due instant. The hub reads the thread, the row and the PR again right before each repair and skips a case that no longer reads the same. A hub that does not hold the `settle` class (a settle) or the `launch` class (a review or a retry) sends nothing. One run settles at most 25 threads and retries at most 10 starts. The report's `repairs` list names each action with its `result`: `repaired`, `skipped`, `failed`, `capped` (the 24-hour cap held) or `left` (for the next run).

While reviews are reporting, a row whose start failed sits in Waiting ("The nightly review tries again") and keeps its Retry button. It returns to Needs you when no review has reported for 36 hours.

### Stories

The review records three defects of docketship itself: a start that failed again (`start-failed-<code>`), a `ready-no-thread` story (`ready-not-started`) and a `checks-disagree` row (`checks-disagree`). Three subjects in one night, or one subject on two nights in a week, file one `self-heal` story labeled `approved`. While that story is open, a later night comments on it. The report's `stories` list holds the URL of each story it filed.

### The question

A repo with three or more `needs-approval` stories raises one Needs you card, `env:<owner/repo>@ready-approval`, that lists them. "Approve all" adds the `approved` label to each. "Leave them" labels nothing. Either answer writes a `ready-approval-answered` record with the issue numbers, and the hub does not ask about those stories again.

## local.json

`local.json` holds settings that belong to one Mac and one person. A missing file reads as empty. The file is strict: an unknown key is an error (`LocalConfigSchema` in `src/config/local-config.ts`).

| Key | Type | Default | What it does |
|---|---|---|---|
| `projects.<name>.dir` | string | the registry entry's `dir` | The repo's checkout on this machine. When the directory does not exist, Docketship uses its own clone under `<stateDir>/clones/`. A leading `~/` is expanded. |
| `projects.<name>.parent` | string | none | Optional parent model name override for the repo's threads. |
| `projects.<name>.cap`, `.loop`, `.args` | number, boolean, array of strings | none | Reserved for compatibility; ignored at runtime. |
| `views` | array | `[]` | Saved dashboard views: `name`, `view`, `viewEpic`, `groupBy` (`state`, `epic`, or `deps`), `sort`, and `filter`. |
| `environments.<id>.projects.<name>.dir` | string | none | The repo's checkout path on the remote environment `<id>`. |

## Workspace default config

`defaultConfigPath` names a JSON file, usually kept in a config repo shared across a team. It is strict and has three keys:

| Key | Type | Default | What it does |
|---|---|---|---|
| `policy` | object | `{}` | Default values for the repo policy keys above. |
| `views` | array | `[]` | Saved views shown in the dashboard. |
| `members` | array of `{ login, role }` | `[]` | The workspace's people by GitHub login; `role` is `maintainer` or `member`. A login not listed is a guest. |

With no `defaultConfigPath`, policy resolves from the package defaults and each `projects.json` entry only.

## Environment variables

Each variable is read from the process environment first and from `~/.config/docketship/env` second. The env file holds one `KEY=VALUE` per line; blank lines and lines starting with `#` are skipped, and one pair of surrounding quotes is removed (`readEnvFile` in `src/config/env-file.ts`). An empty value counts as unset.

### Hub and agent connection

| Variable | Default | What it does |
|---|---|---|
| `DOCKETSHIP_HUB_URL` | none | The hub's address. The agent and every command line tool that talks to the hub need it. `docketship setup` writes it. |
| `DOCKETSHIP_HUB_TOKEN` | none | The hub's local startup secret. Deprecated for CLI and script use; prefer `DOCKETSHIP_API_TOKEN`. |
| `DOCKETSHIP_API_TOKEN` | none | A named `write` API token. `docketship setup` mints one for the hub machine and `docketship join` mints one named after the joining machine; Settings also creates them. The CLIs and `docketship agent run` prefer it over `DOCKETSHIP_HUB_TOKEN`, and revoking it in Settings cuts that machine off. |
| `DOCKETSHIP_TOKEN` | none | The T3 Code session token this machine's agent uses to talk to T3. `docketship setup` mints one when using T3 Code. |
| `DOCKETSHIP_AGENT_VERSION` | `dev` | The version string the agent reports to the hub. |
| `DOCKETSHIP_PASSWORD_SET` | none | Setup writes `1` after it sets the owner password, so a second run does not ask again. |
| `DOCKETSHIP_HUB_CORS_ORIGINS` | none | Comma-separated page origins that may read the hub. A set value replaces the default list. |

### State store

| Variable | Default | What it does |
|---|---|---|
| `DOCKETSHIP_STATE_URL` | none | The state store as `sqlite:<path>`, used when `stateStore.url` is not set. `docketship setup` writes `DOCKETSHIP_STATE_URL=sqlite:~/.local/state/docketship/hub-state.sqlite` into the env file. |

### Relay (setup only)

| Variable | Default | What it does |
|---|---|---|
| `DOCKETSHIP_RELAY_URL` | none | Written into the `relay` block when setup first creates `config.json`. Both relay variables must be set. |
| `DOCKETSHIP_RELAY_CLIENT_ID` | none | The GitHub App client id for that relay block. |

### Setup and onboarding

| Variable | Default | What it does |
|---|---|---|
| `DOCKETSHIP_CHECKOUTS` | `~/Sites`, `~/code`, `~/src`, `~/dev`, `~/projects` and `~/work`, those that exist | A colon-separated list of directories that setup scans for git checkouts. |

### Thread helper commands

A thread runs helper subcommands of the bundled `cli.js`. Each variable below replaces that whole command when it is set and not empty; the default is this Mac's Node binary and `cli.js` followed by the subcommand (`bundleCommand` in `src/templates/templates.ts`).

| Variable | Subcommand it replaces |
|---|---|
| `DOCKETSHIP_ISSUE_STATUS` | `issue-status` |
| `DOCKETSHIP_EPIC_VERIFY` | `epic-verify` |
| `DOCKETSHIP_VERIFY_LIVE` | `verify-live` |
| `DOCKETSHIP_BODY_TEMPLATE` | `body-template` |
| `DOCKETSHIP_BODY_EDIT` | `body-edit` |
| `DOCKETSHIP_BRIEF` | `brief post` |
| `DOCKETSHIP_RUN` | `run post` |
| `DOCKETSHIP_STORY_RELATED` | `story related` |
| `DOCKETSHIP_STORY_FILE` | `story file` |
| `DOCKETSHIP_RAPTOR` | `raptor candidates` |
| `DOCKETSHIP_GH_GET` | `gh get` |
| `DOCKETSHIP_RULE` | `rule` |
| `DOCKETSHIP_GH_TOKEN_COMMAND` | `gh-token` |
| `DOCKETSHIP_SANDBOX_UP` | `sandbox up --json` |
| `DOCKETSHIP_POLICY` | `policy` |

### Other tools

| Variable | Default | What it does |
|---|---|---|
| `DOCKETSHIP_GH_BIN` | the `gh` on `PATH` | The `gh` program the `goal-stop-cap` hook runs. |
| `DOCKETSHIP_SANDBOX_DIR` | the pointer file written by `sandbox up` | The sandbox directory that `sandbox` and `drive` commands act on; `--dir` beats it. |
| `DOCKETSHIP_SANDBOX_IDLE_MS` | `1800000` (30 minutes) | Read by `sandbox up`, which passes it to the hub and fake T3 children. Each child exits when no HTTP request has arrived for this many milliseconds, or when its state directory no longer exists. A value that is not a positive integer gives the default. |

### Variables docketship sets

Docketship sets these in child processes. Nothing reads them as a setting.

| Variable | Set by | Value |
|---|---|---|
| `DOCKETSHIP_SANDBOX` | `docketship sandbox` | `1` in the sandbox's child processes (`src/sandbox/sandbox-cli.ts`). |
| `DOCKETSHIP_DONE_CHECK` | The Done-when check runner | `1` in the environment of each check command (`src/done-check/done-check.ts`). |

### Other variables

`OPENROUTER_API_KEY` is read from the hub's process environment and from the `env` file beside `prefsPath` when checking OpenRouter budget. The variables named by `tokenEnv`, `accessTokenEnv`, and `dpopKeyEnv` in `config.json` are read from the process environment.

## Sentry

Sentry error reporting is off by default. It turns on only when a DSN is set (a DSN is the address Sentry gives a project to send events to). Only the browser dashboard reports; no server process loads the Sentry SDK.

Set the DSN in the hub's environment or env file:

```sh
DOCKETSHIP_SENTRY_DSN=https://<key>@<host>/<project-id>
```

The hub passes the DSN to the page it serves, so enabling Sentry needs no rebuild. A DSN baked in at build time through `SENTRY_DSN` is the fallback; published packages ship with it empty. With neither set, Sentry does not initialize.

With a DSN set, the dashboard forwards warnings, errors, and action failures through the hub's `/sentry-tunnel` route, stripping fields named `token`, `cookie`, `set-cookie`, `authorization`, `password`, or `secret` before sending.
