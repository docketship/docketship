# Local test result cache

Status: live (stories #1601, #1613; pruning #1622, #2218)

A local suite run skips a test file that already passed, in any worktree of this clone, when none of its inputs changed. Vitest 5.1 has no result cache; its `fsModuleCache` stores transformed modules only, and a warm shared module cache saved 3.7 s of a 99.75 s full run (2026-11-02).

## Inputs of a test file

- The test file itself.
- Every repo file in its import closure, read from vitest's server module graph after the run (`project.vite.environments[*].moduleGraph`, walked from the test module id).
- Every repo file its worker read through `node:fs` while the file ran: `readFileSync`, `readFile`, `openSync`, `createReadStream`, the source of `copyFileSync`, and their `fs.promises` forms. A `readdir` of a repo directory records the sorted entry names. An `existsSync`, `stat`, `lstat` or `access` of a repo path records whether it existed.
- In a worker that runs several test files (the `components` and `unit-fast` projects set `isolate: false`), non-code data reads (templates, JSON, fixtures) recorded earlier in the worker carry over to later files; `.ts`/`.js` code reads stay per-file because each file's own import closure is already recorded from the module graph.
- The environment key: Node version, platform, arch, vitest version, vitest project name, and `DOCKETSHIP_PRE_PUSH`. A run with `DOCKETSHIP_PRE_PUSH` set also accepts a record written by a run without it, because the pre-push run skips the wall-clock tests (#1370) and the other run does not (#5552). A run without the variable never accepts a record written with it.
- The global inputs, whose change invalidates every record: `package.json`, `pnpm-lock.yaml`, `.nvmrc`, `vitest.config.ts`, `tsconfig*.json`, the cache helpers under `tests/helpers/test-cache*.ts`, and the setup files of the test's own vitest project.

"Repo file" means a path under the worktree root, outside `node_modules/`, `dist/` and `.git/`. Records store repo-relative paths, so a pass in one worktree matches the same content in another.

## Uncacheable files

A test file whose worker calls a `node:child_process` function gets no record of listed inputs, because the child's reads are invisible. Neither does one that calls `glob`, `globSync`, `opendir` or their `fs.promises` forms, whose reads the recorder cannot list, or `cpSync`/`cp` with a source inside the repo. Such a file gets a whole-worktree record instead (below).

### Whole-worktree records

On `develop` at `a3ce695`, 187 of 1,369 test files were uncacheable. A `pnpm test:affected` on a branch that changed none of their inputs ran all 187 and took 154 s (2026-12-28, 2 workers), so every `git push` paid that after `pnpm check` had run the same files on the same tree.

- A passing uncacheable file gets an entry with two inputs: its own test file, and `tree:.`.
- The `tree:.` marker is `treeMarker(root)`: a sha256 over the path and content of every file `git ls-files --cached --others --exclude-standard` lists and the worktree still holds. Tracked files, and untracked files no ignore rule covers, are in it. `dist/`, `node_modules/` and `.test-cache/` are out, as they are for a listed input.
- The sequencer reads the marker once before the first test file runs and stores it in `DOCKETSHIP_TEST_CACHE_TREE_START`. The reporter reads the marker again after the run and writes whole-worktree entries only when the two are equal, so an edit made while the tests ran leaves no entry. The comparison is by content because `tests/unit/gen-diagrams-script.test.ts` rewrites `packages/core/diagrams/` with the same text on every run.
- A lookup accepts the entry while the worktree hashes the same. Any change to any listed file, a new untracked file, or a deleted file makes the file run again.
- A directory that is not a git worktree gets no whole-worktree entry.
- In PR CI the restored entries carry develop's marker, which a PR's tree never equals, so every uncacheable file still runs there.

One marker read took 174 to 230 ms over 3,116 files (2026-12-28).

Two cases keep their record (#1715):

- A `git` child started with `spawn`, `spawnSync`, `execFile` or `execFileSync`, without a shell, whose `cwd` lies outside the repo root, and whose arguments and `GIT_*` env values name no absolute path inside the root. Such a child reads only its temp fixture. A `git` child with no `cwd` runs in the repo and stays uncacheable, as do `exec`, `execSync` and `fork`.
- A `cpSync` or `fs.promises.cp` whose source lies outside the repo root, such as a git fixture template in the OS temp dir.

## When the cache is on

`scripts/select-tests.ts` sets `DOCKETSHIP_TEST_CACHE=1` for `pnpm test:affected` and `pnpm test:full`, unless `CI` is set without `DOCKETSHIP_TEST_CACHE=1` or `DOCKETSHIP_DONE_CHECK=1` (done-check sets `CI` and `DOCKETSHIP_DONE_CHECK`, #5154) or the arguments include `-t`, `--testNamePattern`, `-u`, `--update`, `--shard`, `--coverage`, `--reporter` or `--no-cache`. A bare `vitest run <file>` never sets it, and with the variable unset no result is read or written. The shared `fsModuleCache` below applies to every local run.

## Storage

`<main checkout root>/.test-cache/` (gitignored), where the main checkout root is the parent of `git rev-parse --git-common-dir`.

- `results/<key>/<entry>.json`: `<key>` hashes the test path, the environment key and the global inputs; `<entry>` hashes the recorded input map. An entry holds `{ test, inputs: { <path>: <sha256 or listing/exists marker> } }`.
- A lookup reads every entry under `<key>` and accepts the first whose recorded inputs all match current content.
- Writes go to a temp file and `rename` into place, so concurrent worktrees never read a half-written entry.
- `modules/<hash>/`: vitest's `fsModuleCachePath`, on whenever `CI` is unset (`moduleCachePath` in `tests/helpers/test-cache.ts`). `<hash>` is the first 8 hex characters of the sha256 of the worktree's `node_modules/.pnpm/lock.yaml`, found by walking up from the root. Vitest 5.1 hashes that file, compares it with the `_metadata.json` in its cache directory, and removes the whole directory on a mismatch (#2154). Worktrees on different installed lockfiles therefore get different directories and never clear each other's entries under a run that is importing from them; worktrees on the same lockfile still share. A local run's start removes every `modules/<hash>/` directory whose mtime is more than 7 days old, except the running worktree's own (`pruneModuleCaches`, #2218).

## Pruning (#1622)

- After `recordPass` renames an entry into `results/<key>/`, it keeps the newest 8 entries of that key by mtime (`MAX_ENTRIES_PER_KEY`) and deletes the rest. The entry just written always survives, including when its mtime ties older ones.
- When a cached run starts, `vitest.config.ts` removes every `docketship-test-cache-*` directory in the OS temp dir whose mtime is more than 24 hours old (`pruneRunDirs`). A killed run leaves such a directory because only its reporter removes it.
- Neither step changes what an entry records or how a lookup matches.

## Run flow

1. The sequencer (wrapping `DurationSequencer`) drops each test file with a matching entry and prints `test cache: <reused> of <total> files passed before at these inputs; running <n>.`
2. A setup file records `node:fs` reads and `child_process` calls per test file into a run directory.
3. A reporter, at `onTestRunEnd`, writes an entry for each test module whose state is `passed`, only when the run had no unhandled errors. It skips a file when any recorded input changed after the run started, and it never writes an entry that lacks the test file itself. A failed write logs one `test cache: could not write records:` line and leaves the run's result alone.

## Not covered

Pruning the local directory (#1622). CI restores records with `actions/cache` (#1613).

## PR CI (#1613)

The hand-kept test map is gone. PR CI selects test files from the same records:

1. A push to `develop` runs the whole suite with `DOCKETSHIP_TEST_CACHE=1` and an empty `.test-cache/results`, so every file runs and every passing, cacheable file gets a record. The job's last step saves the directory with `actions/cache/save` under `test-records-v1-<os>-<sha>`.
2. A pull request restores the newest `test-records-v1-<os>-` cache with `actions/cache/restore` (a PR can read its base branch's caches), then runs `pnpm test:affected HEAD^1` with `DOCKETSHIP_TEST_CACHE=1`. The sequencer drops each test file whose recorded inputs all hash as they did on develop. A file whose input the PR changed or deleted, a file with no record (new, or never passed on develop), and a file that spawns a child process other than the `git` case above all run.
3. `scripts/select-tests.ts` diffs the PR against `HEAD^1`. When a path matches `GLOBAL_GLOBS` (`package.json`, the lockfile, `.nvmrc`, `vitest*.config.ts`, `tsconfig*.json`, build configs, `.github/workflows/**`, `.github/actions/**`, `scripts/select-tests.ts`, `tests/helpers/**`), CI runs the whole suite with the records off. Locally the records stay on for that case, because a record names every input of its test file.
4. A restore miss (first PR after a cache eviction, or a new Node patch version in the environment key) leaves the directory empty, and every file runs.
