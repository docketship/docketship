# Docketship

An autonomous software-delivery control plane on top of GitHub and coding-agent harnesses (starting with T3 Code). It reads GitHub issues and pull requests, derives deterministic row state machines, runs agent threads in isolated worktrees, verifies `## Done when` checks, auto-merges policy-approved work, and surfaces only judgment calls in the **Needs you** inbox.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the live module map and [CONTRIBUTING.md](CONTRIBUTING.md) for PR flow.

## Commands

Node 24 (`.nvmrc`); `pnpm exec` runs it. Never `npm` or `yarn`.

- `pnpm typecheck`: `tsc` on the root workspace (`src/`, `packages/`, `tests/`, `scripts/`) and on `relay/`.
- `pnpm lint`: `scripts/lint-io.ts` (ports-and-adapters I/O guard + floating `.finally()` guard), `scripts/lint-regex.ts` (fails a regex pattern over 60 characters, with 4 or more alternations, any lookaround, 3 or more capture groups, or Markdown syntax, unless `scripts/lint-regex-baseline.json` lists it by file and pattern hash; `--list` prints the baselined sites, `--update-baseline` rewrites the file; each file in its `allowlist` needs `tests/unit/regex-corpus/<file>.test.ts` with a `positive` and a `negative` case), `scripts/lint-boundaries.ts` (module DAG, core purity, cross-unit cycle, and `SRC_ROOT_CAP=5` guard), and `knip` (default + production config).
- `pnpm check`: runs `typecheck`, `lint`, and `test:affected` in one command.
- `pnpm test:unit`: runs ~580 side-effect-free unit specs in ~14s (`--project unit-fast`, `isolate: false`).
- `pnpm test:affected`: runs only the test files whose recorded inputs your diff touched (`reqts/test-result-cache.md`). Use while editing.
- `pnpm exec vitest run --maxWorkers=2 <file>`: run one test file or directory. Never run bare `pnpm test` (it spawns one worker per CPU core and starves parallel work).
- `pnpm test:full`: the full cached suite, once before pushing (`--no-cache` forces a cold run).
- `pnpm test:contract`: the T3 protocol contract suite (`tests/contract/`).
- `pnpm test:sweep-tmp [--dry-run]`: removes test temp directories older than a day from `$TMPDIR`.
- `pnpm build`: bundles the CLI (`tsup` → `dist/cli.js`), Wall Frame (`dist/frame/`), docs (`dist/docs/`), and V2 web UI (`vite build` → `dist/page/`).
- `pnpm dev:sandbox`: boots a local sandbox hub with fake GitHub/agent state and zero external credentials.

`.githooks/pre-push` runs `typecheck`, `lint`, and `test:affected` before every push.

## Module & Folder Map

- `packages/contracts/`: Zod + AsyncAPI wire schemas shared across Hub and Agent. Zero internal dependencies.
- `packages/markdown/`: Leaf package (depends on `marked` only) that parses an issue body into section, list, checkbox, options, fence, code-span and link nodes (`parseMarkdown`, `walk`, `plainText`).
- `packages/core/`: Table-driven state machines (`story-rows`, `epic-rows`, `pr-rows`, `thread-rows`), lifecycle metrics, and lease primitives.
- `packages/hub/`: Always-on Hub server (Feathers 5 + Express + Socket.IO + `/agent-link` WebSocket + OpenAPI + auth + row derivation + automation). Makes zero calls to T3 Code.
- `packages/agent/`: Per-machine daemon connected over `/agent-link` that observes local threads and runs hub commands.
- `src/core/`: Pure domain logic (models, facts, derivation, presentation, automation rules). No I/O.
- `src/ports/` & `src/adapters/`: Port interfaces (`Clock`, `Env`, `GitHubPort`, `GitPort`, `StatePort`, `T3Port`) and their real Node/browser implementations. **Only place for direct I/O under `src/`.**
- `src/page/`: V2 React SPA (`src/page/v2/` mounted by `src/page/main.tsx`).
- `src/config/`, `src/state/`, `src/policy/`: config/registry/policy loading and SQLite/JSON state stores.
- `src/github-mirror/`, `src/github-app/`, `src/github-writes/`, `src/producer/`: GitHub mirror, App token broker, GitHub write/merge actions, and issue/PR readers.
- `src/harness/`, `src/t3/`, `src/launch/`, `src/templates/`, `src/done-check/`: harness-agnostic `SessionHarness` port (with T3 Code adapter), worktree/launch runners, markdown briefs (`_` partials), and `done-check`.
- `src/cli.ts`, `src/cli/` (`src/cli/commands/`): CLI router and subcommand entrypoints (root `src/` stays capped at 5 entry/build files by `scripts/lint-boundaries.ts`).
- `src/readiness/`: The one readiness check list (`READINESS_CHECKS`) that `doctor`, `health`, `setup`, `join` and the hub run; add a check there once and every surface runs it.
- `src/host/`, `src/design/`, `src/frame/`, `src/sandbox/`, `src/verify/`, `src/raptor/`: host/tailnet helpers and optional side tools.
- `relay/`: Optional Cloudflare Worker GitHub webhook relay.
- `hooks/`, `skills/`: Claude Code hooks and installable skills.

`pnpm lint` (`scripts/lint-io.ts`) bans `process.env`, `Date.now()`, zero-argument `new Date()`, value imports of `child_process` or `node:sqlite`, and global `fetch` anywhere under `src/` outside `src/adapters/`, and bans dropped `.finally()` promises across `src/` and `packages/*/src/`. Always take clocks, env, and runners through a port.

## Tests

- `tests/unit/`, `tests/integration/` (`hub/`, `agent/`), `tests/browser/` (Playwright/Chromium), `tests/sim/`, `tests/contract/`.
- Shared fakes and rigs live in `tests/helpers/` (`tests/helpers/hub-rig.ts`, `tests/helpers/fakes/`, `tests/helpers/browser-harness.ts`); fixtures in `tests/fixtures/`.
- Write the failing test first, at the module/HTTP/CLI boundary whenever possible. Keep unit tests for pure logic (parsers, math, state tables) that a boundary test can't exhaust cleanly.
- No test spawns a real `gh`, `git fetch`, or T3 server. Inject fakes through ports or the shared harness.
- Brief goldens (`tests/fixtures/brief/golden/*.txt`) are checked by `tests/unit/brief-goldens.test.ts`; regenerate with `pnpm exec vitest run --maxWorkers=2 tests/unit/brief-goldens.test.ts -u` after editing `src/templates/`.
- Both Vitest configs unset `GIT_DIR` and related vars (`tests/helpers/git-env.ts`) so fixture `git` calls act on temp dirs, not this checkout.

## Naming & Config

The product, package, and binary name is `docketship` (`dist/cli.js`). Config lives in `~/.config/docketship/`, state in `~/.local/state/docketship/`, and env vars start with `DOCKETSHIP_` (see `.env.example` and `docs/configuration.md`).

## Git & Contributing

One issue, one branch (`story/<id>-<slug>` or `chore/...`), one PR against `develop`. Never commit directly to `develop` or `main`. Use conventional commit subjects (`feat`, `fix`, `perf`, `refactor`, `chore`, `docs`, `test`). See [CONTRIBUTING.md](CONTRIBUTING.md).
