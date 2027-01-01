# Maintainer runbook

How to run docketship from a clone, and the checks the maintainers run: the contract test against T3 Code, the sandbox, the GitHub App setup from a clone, and the merge rules of this repo. A user who installs the package reads [getting-started.md](../getting-started.md) instead. This file held the README until the README became the user-facing entry point.

## Run (from a clone)

Needs T3 Code 0.0.44 or newer (`npx t3@latest --version`), Node 24 or newer, pnpm, and `gh` signed in. An older T3 server omits `orchestrationProtocolVersion`, and "Do this" fails with "T3 /.well-known/t3/environment returned an unexpected shape".

```bash
git clone https://github.com/docketship/docketship.git && cd docketship
pnpm install && pnpm build
npm link             # symlinks `docketship` onto PATH, so a later `pnpm build` updates it
export DOCKETSHIP_TOKEN=$(t3 auth session issue --token-only | head -1)
docketship init      # writes ~/.config/docketship/config.json and an empty registry, then names the hub command
```

1. Without the link step, run `node dist/cli.js` from the clone's root wherever this README says `docketship`.
2. `docketship init` re-detects every step, so an interrupted run resumes at the first gap. The config it writes has a `relay` block only when `DOCKETSHIP_RELAY_URL` and `DOCKETSHIP_RELAY_CLIENT_ID` are both set; without one the hub reads GitHub every 15 minutes (`docs/relay.md` deploys a relay, then `docketship relay-login` signs this machine in to it).
3. Add the clone to T3 as a project, either from T3's "Add project" or from the clone's root:
   `curl -X POST <t3Url>/api/projects/mutate -H "authorization: Bearer $DOCKETSHIP_TOKEN" -H 'content-type: application/json' -d "{\"type\":\"project.create\",\"commandId\":\"$(uuidgen)\",\"projectId\":\"$(uuidgen)\",\"title\":\"docketship\",\"workspaceRoot\":\"$PWD\"}"`
   "Do this" fails with "no T3 project has workspaceRoot ..." until T3 knows the directory.
4. `docketship hub serve` starts the hub from the same config (`DOCKETSHIP_TOKEN` must be set); its `/v2/setup` page holds the remaining onboarding steps.
5. From a T3 thread, open the hub page (`http://127.0.0.1:8977/` by default) in the Browser panel. Start on a story row opens a thread on a new branch in a worktree under the project's `.worktrees/`.

The hub (`packages/hub`) reads `registryPath` (default `projects.json` in the config directory; when the file is missing, the hub lists no repos) and lists the stories, epics, pull requests and
environments of every repo in it that has a GitHub tracker. `GET /api/rows` serves them, and a Socket.IO channel pushes each change.
It keeps its state in the sqlite state store (every key under `hub:`) and in `hub.sqlite` under `stateDir` (default `~/.local/state/docketship/`); `clones/` under `stateDir` holds a clone of each repo that has no local checkout.
The agent (`packages/agent`) runs on each machine, reports that machine's T3 threads to the hub over the hub's `/agent-link` WebSocket, and runs the hub's thread commands (settle, interrupt, message, answer and the others) against the local T3.
To add a GitHub repo to the registry, add an entry to `projects.json`; `RegistryProject` in `src/config/registry.ts` lists its fields.

Repo policy (`risk`, `auto_merge`, `scope_risk`, `merge_hold`, `story_default`, `tracker`, `stale_after`,
`epic_stale_after`, `stall_limit`, `merge_window`) resolves in layers: package defaults, then the workspace default config
(`defaultConfigPath`, a JSON file in the config repo; see `default-config.example.json`), then the repo's own
`projects.json` entry, then the repo's committed `.github/docketship.yml`, which the hub and `policy` read through the GitHub
API (no clone). The file holds only the keys the repo changes. Its `merge_hold` patterns add to the lower layers' patterns, so an
override cannot loosen a floor. A repo with no file costs one 404 probe per 10 minutes; a present file is revalidated by ETag.
`docketship policy <repo>` prints each key with the layer that set it.

A registry entry that sets `write_epic_ids: true` lets the hub store an epic's derived short code as the `id:` line of the epic's body (`src/github-writes/epic-id-sync.ts`). An entry without the key is read only: its epics keep a code derived from the title on every read.

The default config's `members` lists the workspace's people as `{ "login", "role" }`, with `role` either `maintainer` or `member`.
`GET /api/me/viewer` matches the login from `gh auth status` against that list, ignoring case, and answers `{ login, role, readOnly }`.
With a default config, `GET /api/rows` moves a Needs-you row that is for someone else to Waiting (`Waiting on dana-dev`). A story waits on its assignees, or a maintainer when it has none.
A PR in review or merge waits on its requested reviewers, and on a maintainer when its author is a bot or nobody is asked. A PR in fix waits on its author (a maintainer when the author is a bot).
A red environment and an epic in verify wait on a maintainer. A running thread's own rows stay with the machine's viewer. The rows reread the viewer every 10 seconds.
With a non-empty `members` list, a login not on it is a `guest` with `readOnly: true` and `notListed: true`. With an empty or absent list the viewer is a `maintainer`, so a one-person workspace sees its own rows in Needs you. The Settings page shows the viewer's login and role.
Merge, Merge now and Mark reviewed need the `maintainer` role; Fix needs `member` or above. A viewer below that role gets 403 from
the hub's `POST /api/rows/<id>:<verb>`, and the hub's `GET /api/rows` lists the button as disabled with the needed role as its tooltip.
A default config with no `members` applies no role check.

Personal settings live in `localConfigPath` (default `~/.config/docketship/local.json`), not in `projects.json`:
`projects.<repo name>.{dir, parent, cap, loop, args}`. A repo's checkout is `local.json`'s `dir`, else the registry
entry's own `dir` when that directory exists, else a clone at `<stateDir>/clones/<name>` that the agent makes
from the entry's `github <owner>/<repo>` tracker. Start then branches its worktree from that clone. T3 Code must know the
clone's directory as a project (step 3 above).

The package installs without a clone (Node 24 or newer). Until it is published to the npm registry,
build a tarball from a clone and install that:

```bash
npm pack --pack-destination /tmp   # from the clone's root; prepack builds dist/
mkdir /tmp/picker-app && cd /tmp/picker-app && npm init -y && npm install /tmp/docketship-*.tgz
DOCKETSHIP_TOKEN=<token> npx docketship hub serve   # reads ~/.config/docketship/config.json
```

After the publish, `npx docketship init` replaces the tarball steps.

The package was called `t3-work-picker` before the rename (#1428). Its config and state dirs, `T3_WORK_PICKER_*` variables and `picker-*` launchd jobs
are no longer read (#1490). The launchd jobs are `com.docketship.docketship-hub`, `docketship-agent` and `docketship-update`; `launchd/install-hub.sh`, `launchd/install-agent.sh` and `launchd/install-picker-update.sh` render them.

The update job (`launchd/update.ts`, every 15 seconds) fetches `origin/develop` and rebuilds a detached `.worktrees/picker-live` worktree once
`origin/develop` has held a commit for `PICKER_QUIET_MS` (the plist and the code default are both 5 minutes) or 5 minutes have passed since the first wait after the last build (`PICKER_MAX_WAIT_MS`, #585).
The build step gets `SENTRY_DSN` from the update job's environment, else from `DOCKETSHIP_SENTRY_DSN` in `~/.config/docketship/env` (#2866), so a re-rendered plist keeps Sentry on in the page bundle; with neither it builds without a DSN and logs one line. After a successful build it kickstarts the loaded hub and agent jobs. `pnpm install` runs only when `pnpm-lock.yaml` changed since the built commit, and a commit that touches only `reqts/`,
`docs/`, `tests/` or `*.md` files is checked out and rebuilt into `dist` without an install or a kickstart (#1235). The install and build run under
`nice -n 10`, and the update job carries `ProcessType` `Standard`. Each install, build and load-check step has a timeout (`PICKER_STEP_TIMEOUT_MS`, default 10 minutes): a step that hits it is killed with its process group, logged, and retried on the next tick (#2177). A changed plist takes effect when the job reloads (`launchctl bootout` then `bootstrap`); the updater's kickstart does not reload it. The update job runs `.worktrees/picker-live/launchd/update.ts`, so each build also advances the updater's own code (#584). After each checkout the updater imports the new `update.ts` in a child node; if that fails, it puts the worktree back on the previous commit and reports `build-failed`, so the next tick can still fetch the fix (#589). The installer prints a `node .../update.ts` command to run once first,
so that worktree and its `dist/` exist before the job loads.

A picker story is done when the live hub runs its merge commit. The last step before a picker story moves to done is `docketship verify-live <merge sha>` (or `node dist/cli.js verify-live <merge sha>` from a checkout). The command reads the updater's state for that sha (`.updater-state.json` at the live checkout's root: queued, waiting, building, restarting, live, unchanged or failed), prints it on each wait line, requests the live build only once the updater reports the sha live, exits 0 on `unchanged` (a docs-only sha the updater checked out and rebuilt without a restart), and exits 1 at once with the build's error when the updater failed. Its last line is always a `verdict:` line. When the story the merge commit closes has `journey: <feature>/<name>` Done-when items, the command then runs each against the live page, read-only (the journeys live in `verify/features/<feature>.md` under `## Journeys`), prints one `journey <feature>/<name>: pass|fail` line per item before its `verdict:` line, and exits 1 when a journey fails.
It reads the build id from the hub's `/api/system` (`DOCKETSHIP_HUB_URL` and `DOCKETSHIP_API_TOKEN`), prints the live and expected ids, and exits 0 when the live build is the merge commit or has it as an ancestor (`git merge-base --is-ancestor`, run in the current directory), and 1 otherwise. With no hub configured it exits 2 naming `DOCKETSHIP_HUB_URL` (`--sandbox` needs no hub).
It retries for up to 12 minutes, which covers the updater's 5-minute quiet period plus a tick and a build, and never restarts the hub. While the updater's record for the sha is `waiting` and its `since` is within the updater's 6-minute maximum wait, the deadline is at least `since` plus 6 minutes plus a tick and a build (7 minutes).

## First-time setup: `docketship init`

`docketship init` takes a developer who has `gh` signed in to a picker page with rows on it, without a hand-written config or registry. It runs Who (`gh` login and the `repo` scope) and This machine (T3 Code answering, `DOCKETSHIP_TOKEN` set, a config file) in the terminal, then names `docketship hub serve`; the hub's `/setup` page holds Repos, Repo setup, Events and First view. Every run re-detects every step, so an interrupted run resumes at the first gap with no progress file. The only state it keeps is `~/.config/docketship/onboarding.json` (declined App installs and repos not to track).

Flags: `--config <path>`, `--t3-url <url>` (default `http://127.0.0.1:3773`), `--checkouts <dir>` (default: the first of `~/Sites`, `~/code`, `~/src`, `~/dev`, `~/projects`, `~/work` that exist; `DOCKETSHIP_CHECKOUTS` takes a colon-separated list). On a terminal, a machine with no config is asked three questions: where checkouts live (written as `checkoutRoots`; `--checkouts` skips the question), the default provider as `instance / model` (written as `default.modelSelection`), and the max threads running at once (written as `maxThreads`; default 4; a Start, Start new or Retry pressed while that many threads are starting, working or delegating waits as `Queued (N running)` and launches when one ends, or drops when Cancel is pressed on its row; the queue is saved to `start-queue.json` under `stateDir`, so a restart keeps it). Enter takes the bracketed default. A piped run, or a machine that already has a config, asks nothing. A new config gets a `relay` block only when `DOCKETSHIP_RELAY_URL` and `DOCKETSHIP_RELAY_CLIENT_ID` are both set (`docs/relay.md`). A repo stays on tier 3 polling until the developer signs in to the relay on the Events step. The design is `reqts/onboarding-wizard.md`.

## Contract test

Runs the T3 client's calls (`src/t3/client.ts`) against a T3 dev server built from t3code `337c5858c3` (tag `v0.1.8-nightly.20261105.4218`, the build #2181 tested; protocol 2; the
nightly workflow `.github/workflows/contract-nightly.yml` builds the same commit, runs `pnpm test:contract`, records
T3's answers to `tests/fixtures/t3-contract/responses.json`, and fails on a fixture diff — a protocol change cannot
pass silently. `tests/contract/t3-contract-replay.test.ts` runs the same scenario against the shared FakeT3 serving
those fixtures. To re-pin, bump `T3CODE_COMMIT` and `T3CODE_VERSION` (the tag's version; a source checkout reports the version in its
`package.json`, 0.1.7 on this commit, and the workflow stamps the tag's version with t3code's `update-release-package-versions.ts` script) in the workflow, this section, and copy the fresh fixtures out of the
nightly run's artifact).
Last passed 2026-11-08 against t3code `337c5858c3` (0.1.8-nightly, protocol 2). The pin was `2f4da5de4e` (0.1.5) until #2208: on
0.1.5 the first turn on a thread made by `agentSessions.import` failed, on 0.1.8 it resumes the session (#2181).
Use a throwaway `--base-dir` and a spare port, so the run never touches a T3 server you use day to day:

```bash
git -C <t3code checkout> worktree add --detach /tmp/t3code-contract 337c5858c3
cd /tmp/t3code-contract && pnpm install
node scripts/update-release-package-versions.ts 0.1.8-nightly.20261105.4218   # serverVersion, as the workflow stamps it
pnpm --filter t3 exec node src/bin.ts serve --port 3799 --base-dir /tmp/t3-contract --no-browser &
TOKEN=$(cd apps/server && node src/bin.ts auth session issue --base-dir /tmp/t3-contract --token-only | head -1)
cd <docketship clone>
T3_CONTRACT_URL=http://127.0.0.1:3799 T3_CONTRACT_TOKEN=$TOKEN pnpm test:contract
# Recording a fresh fixture file for the shared FakeT3:
T3_CONTRACT_URL=http://127.0.0.1:3799 T3_CONTRACT_TOKEN=$TOKEN \
  T3_CONTRACT_RECORD=tests/fixtures/t3-contract/responses.json \
  T3_CONTRACT_T3CODE_COMMIT=337c5858c33bc7f8f6dfd391a2c279fa0f7e4d17 pnpm test:contract
```

`pnpm --filter t3 dev -- serve ...` fails: T3's CLI reads pnpm's `--` as a positional argument.
The mint prints the token and then an empty line, hence `head -1`.

The test creates a throwaway git repo under the OS temp dir as the project, and one thread in it, in plan mode with approval required.
A live run leaves a `picker contract` project behind (no project deletion command is available).

### Import test (#2181)

`node --experimental-strip-types scripts/t3-import-test.ts --t3code <t3code checkout>` serves that checkout on a new `--base-dir` and its own `CLAUDE_CONFIG_DIR`, imports a hand-made Claude transcript with `agentSessions.import`, sends one follow-up turn, and prints the imported message count and the reply. The turn needs `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` in the environment. Results: `docs/analysis/2026-11-06-headless-threads-into-t3.md`.

### Model table run (#1098)

The workflow's `model-table` job starts a scratch thread on each of the six cells of `DEFAULT_TABLE` (`src/model-select/table.ts`), waits for the `YOU CAN SETTLE THIS ISSUE NOW.` ending, settles the thread, and prints one line per cell (`tests/contract/model-table.contract.test.ts`, runner in `tests/helpers/model-table-run.ts`):

```
model-table menial/claude claudeAgent/claude-sonnet-5-5 started=yes reported=yes settled=yes 41s
```

The job fails when a cell prints `no`, when fewer than six lines print, or when repository secret `OPENROUTER_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` is unset. The openrouter cells spend OpenRouter credit (one one-line reply each). A local run needs `T3_CONTRACT_MODEL_TABLE=1` on top of the url and token above; `T3_CONTRACT_CELL_TIMEOUT_MS` (default 300000) bounds each cell.

## Sandbox and drive

`docketship sandbox up --json` starts a throwaway hub and a fake T3 on spare ports, in a new directory under the OS temp dir. The hub serves a fixture registry (`acme/widgets`: an epic and three stories, one with a thread on the fake remote T3). It runs with `HOME` set inside that directory and `gh` off `PATH`, so it reads nothing from `~/.t3` or `~/.config/docketship` and makes no GitHub call.

```bash
docketship sandbox up --json            # prints port, url, stateDir and the two pids
docketship drive snapshot               # the page's rows and banners as JSON
docketship drive click E1-5 start       # click a row's action button (row by key, id cell or number)
docketship drive screenshot /tmp/p.png
docketship sandbox t3 stop              # the fake remote T3 stops answering; the page shows its "T3 does not answer" banner within 1 s
docketship sandbox t3 start
docketship sandbox down                 # stops both processes by recorded pid and removes the directory
```

`drive` opens the page in headless Chromium through `playwright-core`. Install the browser once with `pnpm exec playwright-core install chromium`. `--dir <stateDir>` (or `DOCKETSHIP_SANDBOX_DIR`) picks a sandbox when several are up; a bare command acts on the first one still running.

## Options source

The hub builds its rows in its own process (`packages/hub/src/rows-service.ts`). It reads the registry and GitHub (through the App token, the relay's webhooks and `gh`),
and takes the threads from the agents' reports.

`stateDir` must be unique per hub process. Two hubs sharing one `stateDir` share `hub.sqlite`.

## GitHub App for reads

The hub reads GitHub through a GitHub App installation token when `githubApp` is configured (LIVE-4a, #121). The App's rate-limit budget is separate from the `gh` login's 5,000 GraphQL points per hour, which every Claude thread also spends. Writes, merges and the GET before a PATCH stay on the login.

1. Run `docketship github-app register` from a checkout whose `origin` remote is the GitHub repo that hosts your docketship (or pass `--homepage https://github.com/<owner>/<repo>` from anywhere). `docketship setup` names this step when the config has no `githubApp` block. It serves one page on `127.0.0.1` (port 8975, or the next free port) with a button that registers an App named `docketship-<your gh login>` (homepage: the `origin` repo's URL) through GitHub's manifest flow: read-only Metadata, Contents, Issues, Pull requests, Checks and Commit statuses, eight webhook events, and the webhook inactive. It writes `~/.config/docketship/github-app.pem` and `~/.config/docketship/webhook-secret` (mode 600, in a mode 700 directory), refuses to overwrite either file, merges the `githubApp` block (`appId` and `privateKeyPath`) into `~/.config/docketship/config.json` without changing any other key (a config that already has a `githubApp` block is left as it is, and the command says so), prints the App's installation URL, and never prints the key or the secret. To register by hand instead, create the App with those permissions and save its private key to `~/.config/docketship/github-app.pem` with mode 600.
2. Install it on the GitHub accounts and organizations whose repos the hub watches.
3. `privateKeyPath` in the `githubApp` block overrides the key location; a leading `~/` expands to the home directory.
4. Restart the hub.
5. Verify with `GH_TOKEN=<installation token> gh api graphql -f query='{rateLimit{used}}'`.

A repo no installation covers is read on the `gh` login, and the hub logs `github-app: no installation covers <repo>; reading on the gh login` once per repo. An unreadable or non-PEM key file reports one line on stderr that names the key path (never its contents) at start, and the hub reads on the `gh` login.

The synchronous tracker read uses the login until an async read has minted a token. A token revoked mid-life keeps failing reads until it is within 5 minutes of expiry, so restart the hub after uninstalling the App. When a re-mint fails, the hub keeps serving the held token until it expires, then falls back to the login; after a success, a later failure logs again.

**Without the App's private key (LIVE-159, #159).** Only the person who registered the App holds its private key. Another person's hub has a `relay` block and runs `relay-login`, which saves the GitHub user token and its refresh token at `github-user-token.json` beside the relay session (mode 600). With no usable `githubApp` key, the hub reads with that token. It refreshes the token with the refresh token when under 5 minutes remain (no client secret; GitHub does not require one for device-flow tokens), and it reads a repo with the token only when `GET /user/installations` lists the repo for that user. Any other repo, and any failed refresh, reads on the `gh` login with one log line. Run `relay-login` again when the refresh token is revoked or expired.

## Merging into develop

`develop` is protected (#111). A PR merges only when the `test` check from GitHub Actions is green. A PR branch that is behind `develop` can still merge; GitHub does not require an update first.
Admins are not held to the rule, and no review is required.

## Checks before a push

`pnpm install` points git at `.githooks/`. Its `pre-push` hook runs `pnpm typecheck` and `pnpm test:affected origin/develop --maxWorkers=2` and blocks the push when either fails. In a worktree with no `node_modules` it runs `pnpm install --frozen-lockfile` first, and it runs `git fetch origin develop` when `origin/develop` is missing; a failed install or fetch also blocks the push. `git push --no-verify` skips the hook once. The full suite runs in about 15 seconds on a laptop. `.nvmrc` and CI both use Node 24.

`package.json` declares that Node in `devEngines.runtime`, so pnpm downloads the `.nvmrc` major and runs every `pnpm run`/`pnpm exec` script with it — on a machine whose shell Node differs (for example a vite-plus install), the hook's typecheck and every local script still match CI's Node. Bumping `.nvmrc` means bumping the `devEngines.runtime` major too (`tests/integration/pnpm-node-version.test.ts` fails when they drift).

In CI, a PR runs its affected tests on one shard, and a new push to the PR cancels the older run. Merges to `develop` that land while a run is going share one queued run. The repo variable `CI_RUNNER` (for example `self-hosted`) moves every job off GitHub-hosted runners.
