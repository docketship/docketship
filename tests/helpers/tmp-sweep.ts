// #1683: removes the test temp directories that killed runs and older test versions left in the OS temp dir. A directory goes when its
// name is a known test prefix plus the six characters mkdtemp appends and it is more than a day old; nothing else in the temp dir is touched.
import { lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Set to `1` by the first config load of a run, so a nested vitest run does not sweep again. */
export const TEST_TMP_SWEEP_ENV = 'DOCKETSHIP_TEST_TMP_SWEEP'

/** A directory this old belongs to a run that was killed before `afterEach` or `afterAll` removed it (#1622 uses the same age for run directories). */
const TMP_SWEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000

/**
 * Prefixes no test source names any more: tmpDir's default, and directories made by test versions before #1433 or by tests since deleted.
 * `ls -f $TMPDIR` on 2026-11-03 counted 7,844 `picker-snooze-`, 6,678 `views-bridge-` and 6,595 `test-map-coverage-` entries.
 */
const RETIRED_PREFIXES = ['picker-test-', 'picker-snooze-', 'views-bridge-', 'test-map-coverage-', 'test-file-reads-cache-']

/**
 * Prefixes a test helper builds from a name its caller passes, which no literal shows: `makeLadderRepo(name)` in tests/helpers/ladder-repo.ts (deleted in chore/docketship-audit-cleanup) made
 * `<name>-XXXXXX`, and tests/integration/fresh-machine.git.test.ts and github-freshness.test.ts pass these four repo names.
 */
const HELPER_PREFIXES = ['alpha-', 'beta-', 'app-', 'lib-']

/** mkdtemp appends six characters from this set. */
const RANDOM_SUFFIX = /^[A-Za-z0-9]{6}$/

/** `tmpDir('x-')`, `realTmpDir("x-")` and `mkdtempSync(join(tmpdir(), 'x-'))`: a literal prefix, with no interpolation. */
const PREFIX_CALL = /\b(?:tmpDir|realTmpDir|mkdtempSync|mkdtemp)\(\s*(?:join\(\s*tmpdir\(\)\s*,\s*)?(['"`])([A-Za-z0-9._-]+)\1/g

/** The test prefixes: every literal prefix a file under `testsDir` passes to a temp-dir call, and the retired and helper-built ones. */
export function knownTestPrefixes(testsDir: string): string[] {
  const prefixes = new Set([...RETIRED_PREFIXES, ...HELPER_PREFIXES])
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'fixtures' || entry.name === 'node_modules') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(?:ts|tsx|mjs)$/.test(entry.name)) for (const match of readFileSync(path, 'utf8').matchAll(PREFIX_CALL)) prefixes.add(match[2] as string)
    }
  }
  walk(testsDir)
  return [...prefixes]
}

/** Removes `<prefix><six characters>` directories under `tmpRoot` whose mtime is more than `maxAgeMs` before `nowMs`; returns the names. A file or symlink is never removed. */
export function sweepTestTmpDirs(tmpRoot: string, nowMs: number, prefixes: readonly string[], opts: { maxAgeMs?: number; dryRun?: boolean } = {}): string[] {
  const known = new Set(prefixes)
  const maxAgeMs = opts.maxAgeMs ?? TMP_SWEEP_MAX_AGE_MS
  let names: string[]
  try {
    names = readdirSync(tmpRoot)
  } catch {
    return []
  }
  const removed: string[] = []
  for (const name of names) {
    if (name.length <= 6 || !RANDOM_SUFFIX.test(name.slice(-6)) || !known.has(name.slice(0, -6))) continue
    try {
      const dir = join(tmpRoot, name)
      const stat = lstatSync(dir)
      if (!stat.isDirectory() || nowMs - stat.mtimeMs <= maxAgeMs) continue
      if (!opts.dryRun) rmSync(dir, { recursive: true, force: true })
      removed.push(name)
    } catch {
      // Another run removed it first, or it is not ours to remove.
    }
  }
  return removed
}

/** The sweep at a run's start, once per run: the first config load sets TEST_TMP_SWEEP_ENV, which a nested vitest run inherits. `testsDir` is the repo's tests/ directory. */
export function sweepAtRunStart(testsDir: string): void {
  if (process.env[TEST_TMP_SWEEP_ENV]) return
  process.env[TEST_TMP_SWEEP_ENV] = '1'
  sweepTestTmpDirs(tmpdir(), Date.now(), knownTestPrefixes(testsDir))
}
