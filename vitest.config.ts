import { configDefaults, defineConfig } from 'vitest/config'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DurationSequencer } from './tests/helpers/duration-sequencer.js'
import { dropGitRepoEnv } from './tests/helpers/git-env.js'
import { CachingSequencer } from './tests/helpers/test-cache-sequencer.js'
import { sweepAtRunStart } from './tests/helpers/tmp-sweep.js'
import { ISOLATED_UNIT_FILES } from './tests/helpers/vitest-isolated-units.js'
import { RUN_DIR_ENV, RUN_DIR_PREFIX, RUN_OWNER_ENV, RUN_START_ENV, mainCheckoutRoot, moduleCachePath, pruneModuleCaches, pruneRunDirs } from './tests/helpers/test-cache.js'

dropGitRepoEnv()

// #1683: a run that was killed before afterEach or afterAll leaves its tmpDir directories behind, and so did test versions before #1433. The first config load of a
// run removes the known test prefixes older than a day; a nested vitest run inherits the variable and skips it.
sweepAtRunStart(join(import.meta.dirname, 'tests'))

// #1601: the result cache is on only for scripts/select-tests.ts runs, which set DOCKETSHIP_TEST_CACHE. A plain vitest run is unchanged.
const resultCache = process.env.DOCKETSHIP_TEST_CACHE === '1'
// Workers inherit this env var and write one record per test file into the directory; the reporter reads and removes it.
// A test that runs a nested vitest inherits the variable; only the process that made the directory (RUN_OWNER_ENV) reports and removes it.
if (resultCache && !process.env[RUN_DIR_ENV]) {
  // #1622: a run that was killed leaves its directory behind; the next cached run removes those older than a day.
  pruneRunDirs(tmpdir(), Date.now())
  process.env[RUN_DIR_ENV] = mkdtempSync(join(tmpdir(), RUN_DIR_PREFIX))
  process.env[RUN_OWNER_ENV] = String(process.pid)
  process.env[RUN_START_ENV] = String(Date.now())
}
// #2218: the directory of a lockfile hash no worktree uses any more stays on disk; every local run removes those a week old and keeps its own.
if (!process.env.CI) {
  const mainRoot = mainCheckoutRoot(process.cwd())
  pruneModuleCaches(mainRoot, moduleCachePath(mainRoot, process.cwd()), Date.now())
}
const cacheSetup = resultCache ? ['tests/helpers/test-cache-setup.ts'] : []

export default defineConfig({
  test: {
    // #811: vitest defaults to availableParallelism() - 1 workers, which is 1 on a private repo's 2-vCPU runner.
    // 2026-11-09: a thread's plain `vitest run` took 11 workers on Studio's 12 cores, several threads at once (load 83); every run takes 2 unless DOCKETSHIP_TEST_WORKERS says more.
    maxWorkers: process.env.CI ? 2 : Number(process.env.DOCKETSHIP_TEST_WORKERS ?? 2),
    // #919: --shard splits files by their recorded CI duration (tests/test-durations.json), not by equal file counts.
    sequence: { sequencer: resultCache ? CachingSequencer : DurationSequencer },
    // #1601: transformed modules persist in the main checkout's .test-cache, shared by every worktree of the clone.
    // #2154: one directory per installed-lockfile hash, because vitest clears a directory whose recorded hash differs from the running worktree's.
    fsModuleCache: !process.env.CI,
    ...(process.env.CI ? {} : { fsModuleCachePath: moduleCachePath(mainCheckoutRoot(process.cwd()), process.cwd()) }),
    ...(resultCache ? { reporters: ['default', './tests/helpers/test-cache-reporter.ts'] } : {}),
    // BRIEF-5 (#107), PICKER-93 (#93): golden messages name the status, verify-live and body-template commands without this machine's absolute paths.
    env: { DOCKETSHIP_ISSUE_STATUS: 'docketship issue-status', DOCKETSHIP_LESSON: 'docketship lesson', DOCKETSHIP_VERIFY_LIVE: 'docketship verify-live', DOCKETSHIP_BODY_TEMPLATE: 'docketship body-template', DOCKETSHIP_BODY_EDIT: 'docketship body-edit', DOCKETSHIP_POLICY: 'docketship policy', DOCKETSHIP_STORY_RELATED: 'docketship story related', DOCKETSHIP_STORY_FILE: 'docketship story file', DOCKETSHIP_BRIEF: 'docketship brief post', DOCKETSHIP_RUN: 'docketship run post', DOCKETSHIP_RAPTOR: 't3-work-picker raptor candidates', DOCKETSHIP_GH_GET: 'docketship gh get', DOCKETSHIP_RULE: 'docketship rule', DOCKETSHIP_GH_TOKEN_COMMAND: 'docketship gh-token', DOCKETSHIP_SANDBOX_UP: 'docketship sandbox up --json' },
    projects: [
      // #811: the jsdom component files share workers instead of spawning one per file, which halved their import and environment time.
      // A full-suite run with isolation off broke start-worktree.git, thread-limits-store and row-log, so only these files opt out.
      { extends: true, test: { name: 'components', include: ['tests/unit/**/*.test.tsx'], isolate: false, setupFiles: [...cacheSetup, 'tests/helpers/tmp-setup.ts', 'tests/helpers/components-setup.ts'] } },
      // #1069: the test ports replace the bridge's `process.env.VITEST` checks; `gh`, other programs, other hosts and the T3 app reject.
      // #1353: real-git tests spawn git, which took over vitest's 5 s default on a busy host (full runs at load average 30 to 97 failed 8 to 24 tests with no code change).
      // The unit files with no module, global or process side effects share workers with isolate: false, like `components`; the list of those that keep isolation is tests/helpers/vitest-isolated-units.ts.
      { extends: true, test: { name: 'unit-fast', include: ['tests/unit/**/*.test.ts'], exclude: [...configDefaults.exclude, ...ISOLATED_UNIT_FILES], isolate: false, setupFiles: [...cacheSetup, 'tests/helpers/vitest-fast-setup.ts', 'tests/helpers/tmp-setup.ts', 'tests/helpers/ports-setup.ts'], testTimeout: 60_000, hookTimeout: 60_000 } },
      { extends: true, test: { name: 'node', include: [...ISOLATED_UNIT_FILES, 'tests/integration/**/*.test.ts', 'tests/sim/**/*.test.ts'], setupFiles: [...cacheSetup, 'tests/helpers/tmp-setup.ts', 'tests/helpers/ports-setup.ts'], testTimeout: 60_000, hookTimeout: 60_000 } },
      // docketship#2957: the picker home in real Chromium (vite build plus route stubs). One file per viewport width; a build and a browser launch take far longer than a unit test.
      { extends: true, test: { name: 'browser', include: ['tests/browser/**/*.test.ts'], setupFiles: [...cacheSetup, 'tests/helpers/tmp-setup.ts', 'tests/helpers/ports-setup.ts'], testTimeout: 120_000, hookTimeout: 180_000 } },
    ],
  },
})
