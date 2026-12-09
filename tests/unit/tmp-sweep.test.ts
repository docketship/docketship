// #1683: the sweep of test temp directories that killed runs and older test versions left in the OS temp dir.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TEST_TMP_SWEEP_ENV, knownTestPrefixes, sweepTestTmpDirs } from '../helpers/tmp-sweep.js'
import { realTmpDir } from '../helpers/tmp.js'

const DAY_MS = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-11-03T12:00:00Z')

/** A directory `name` under `root` whose mtime is `ageMs` before NOW, holding one file so the sweep must remove it recursively. */
function dirAged(root: string, name: string, ageMs: number): string {
  const dir = join(root, name)
  mkdirSync(dir)
  writeFileSync(join(dir, 'f.txt'), 'x')
  const when = new Date(NOW - ageMs)
  utimesSync(dir, when, when)
  return dir
}

afterEach(() => vi.unstubAllEnvs())

describe('sweepTestTmpDirs', () => {
  it('removes a known-prefix directory older than a day, with its contents, and keeps a newer one', () => {
    const root = realTmpDir('tmp-sweep-')
    const old = dirAged(root, 'picker-state-aB3dE9', 2 * DAY_MS)
    const fresh = dirAged(root, 'picker-state-zZ9yX8', DAY_MS - 60_000)
    expect(sweepTestTmpDirs(root, NOW, ['picker-state-'])).toEqual(['picker-state-aB3dE9'])
    expect(existsSync(old)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
  })

  it('keeps a directory whose prefix is not a known test prefix, however old', () => {
    const root = realTmpDir('tmp-sweep-')
    const other = dirAged(root, 'moltbot-aB3dE9', 30 * DAY_MS)
    expect(sweepTestTmpDirs(root, NOW, ['picker-state-'])).toEqual([])
    expect(existsSync(other)).toBe(true)
  })

  it('keeps a name that is a known prefix plus something other than six random characters', () => {
    const root = realTmpDir('tmp-sweep-')
    const longer = dirAged(root, 'picker-state-aB3dE9x', 5 * DAY_MS)
    const dashed = dirAged(root, 'picker-state-aB3-E9', 5 * DAY_MS)
    const nested = dirAged(root, 'picker-state-wt-aB3dE9', 5 * DAY_MS)
    const bare = dirAged(root, 'picker-state-', 5 * DAY_MS)
    expect(sweepTestTmpDirs(root, NOW, ['picker-state-'])).toEqual([])
    for (const dir of [longer, dashed, nested, bare]) expect(existsSync(dir)).toBe(true)
  })

  it('removes the directory for the longer of two prefixes that share a start', () => {
    const root = realTmpDir('tmp-sweep-')
    const wt = dirAged(root, 'picker-wt-aB3dE9', 2 * DAY_MS)
    expect(sweepTestTmpDirs(root, NOW, ['picker-', 'picker-wt-'])).toEqual(['picker-wt-aB3dE9'])
    expect(existsSync(wt)).toBe(false)
  })

  it('keeps a file and a symlink that carry a known prefix', () => {
    const root = realTmpDir('tmp-sweep-')
    const target = dirAged(root, 'target-dir', 5 * DAY_MS)
    const file = join(root, 'picker-state-fileAB')
    writeFileSync(file, 'x')
    utimesSync(file, new Date(NOW - 5 * DAY_MS), new Date(NOW - 5 * DAY_MS))
    const link = join(root, 'picker-state-linkAB')
    symlinkSync(target, link)
    expect(sweepTestTmpDirs(root, NOW, ['picker-state-'])).toEqual([])
    expect(existsSync(file)).toBe(true)
    expect(existsSync(link)).toBe(true)
    expect(existsSync(join(target, 'f.txt'))).toBe(true)
  })

  it('returns nothing for a temp dir that cannot be read', () => {
    expect(sweepTestTmpDirs(join(realTmpDir('tmp-sweep-'), 'absent'), NOW, ['picker-state-'])).toEqual([])
  })
})

describe('knownTestPrefixes', () => {
  it('lists the prefix literals that tests pass to tmpDir, realTmpDir and mkdtempSync, and the prefixes of removed tests', () => {
    const root = realTmpDir('tmp-sweep-')
    mkdirSync(join(root, 'unit'))
    writeFileSync(
      join(root, 'unit', 'a.test.ts'),
      [
        `const a = tmpDir('alpha-state-')`,
        `const b = realTmpDir("beta-wt-")`,
        `const c = mkdtempSync(join(tmpdir(), 'gamma-'))`,
        `const d = tmpDir(prefix)`,
      ].join('\n'),
    )
    const prefixes = knownTestPrefixes(root)
    expect(prefixes).toEqual(expect.arrayContaining(['alpha-state-', 'beta-wt-', 'gamma-', 'picker-snooze-', 'views-bridge-', 'alpha-', 'lib-']))
    expect(prefixes).not.toContain('')
  })

  it('finds the prefixes this repo’s own tests use, including the ones named in #1683', () => {
    const prefixes = knownTestPrefixes(join(import.meta.dirname, '..'))
    for (const prefix of ['picker-prefs-', 'onboard-', 'picker-state-', 't3-source-']) expect(prefixes).toContain(prefix)
  })
})

describe('the sweep at a test run start', () => {
  it('vitest.config.ts removes an old known-prefix directory from the OS temp dir once, when the guard is unset', async () => {
    const root = realTmpDir('tmp-sweep-')
    const old = dirAged(root, 'picker-state-aB3dE9', 3 * DAY_MS)
    const other = dirAged(root, 'moltbot-aB3dE9', 3 * DAY_MS)
    vi.stubEnv('TMPDIR', root)
    vi.stubEnv(TEST_TMP_SWEEP_ENV, '')
    // Not a call of Date.now(): the config sweeps by real time, and the directories above are older than a day by it.
    const realNow = Date.now()
    const when = new Date(realNow - 3 * DAY_MS)
    utimesSync(old, when, when)
    utimesSync(other, when, when)
    vi.resetModules()
    await import('../../vitest.config.ts')
    expect(existsSync(old)).toBe(false)
    expect(existsSync(other)).toBe(true)
    expect(process.env[TEST_TMP_SWEEP_ENV]).toBe('1')
  })

  it('vitest.config.ts leaves the directory alone when the guard is set, as in a nested vitest run', async () => {
    const root = realTmpDir('tmp-sweep-')
    const old = dirAged(root, 'picker-state-aB3dE9', 3 * DAY_MS)
    const when = new Date(Date.now() - 3 * DAY_MS)
    utimesSync(old, when, when)
    vi.stubEnv('TMPDIR', root)
    vi.stubEnv(TEST_TMP_SWEEP_ENV, '1')
    vi.resetModules()
    await import('../../vitest.config.ts')
    expect(existsSync(old)).toBe(true)
  })
})

describe('the contract config', () => {
  it('vitest.contract.config.ts removes an old known-prefix directory from the OS temp dir when the guard is unset', async () => {
    const root = realTmpDir('tmp-sweep-')
    const old = dirAged(root, 'picker-state-aB3dE9', 3 * DAY_MS)
    const when = new Date(Date.now() - 3 * DAY_MS)
    utimesSync(old, when, when)
    vi.stubEnv('TMPDIR', root)
    vi.stubEnv(TEST_TMP_SWEEP_ENV, '')
    vi.resetModules()
    await import('../../vitest.contract.config.ts')
    expect(existsSync(old)).toBe(false)
  })
})

describe('pnpm test:sweep-tmp (scripts/sweep-test-tmp.ts)', () => {
  const script = join(import.meta.dirname, '..', '..', 'scripts', 'sweep-test-tmp.ts')
  const run = (root: string, ...args: string[]) =>
    spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', script, ...args], { env: { ...process.env, TMPDIR: root }, encoding: 'utf8' })

  it('removes known-prefix directories older than a day, keeps the rest and prints the count', () => {
    const root = realTmpDir('tmp-sweep-')
    const when = new Date(Date.now() - 3 * DAY_MS)
    const old = join(root, 'picker-prefs-aB3dE9')
    const fresh = join(root, 'picker-prefs-zZ9yX8')
    const other = join(root, 'moltbot-aB3dE9')
    for (const dir of [old, fresh, other]) mkdirSync(dir)
    for (const dir of [old, other]) utimesSync(dir, when, when)
    const r = run(root)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('removed 1 directories')
    expect(existsSync(old)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(other)).toBe(true)
  })

  it('--dry-run lists a directory and removes nothing', () => {
    const root = realTmpDir('tmp-sweep-')
    const old = join(root, 'picker-prefs-aB3dE9')
    mkdirSync(old)
    const when = new Date(Date.now() - 3 * DAY_MS)
    utimesSync(old, when, when)
    const r = run(root, '--dry-run')
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('picker-prefs-aB3dE9')
    expect(existsSync(old)).toBe(true)
  })
})
