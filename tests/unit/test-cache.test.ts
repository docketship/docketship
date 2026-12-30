// #1601: the local test result cache (tests/helpers/test-cache.ts) and the fs/child_process recorder.
import { execFile, execFileSync, execSync, spawnSync } from 'node:child_process'
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { finishRecording, startRecording, stopRecording } from '../helpers/test-cache-recorder.js'
import TestCacheReporter from '../helpers/test-cache-reporter.js'
import { MAX_ENTRIES_PER_KEY, RUN_DIR_PREFIX, editedSince, envKey, globalInputsHash, moduleCachePath, pruneModuleCaches, pruneRunDirs, recordFileName, lookupPass, recordPass, resultKey, snapshotInputs, treeMarker } from '../helpers/test-cache.js'
import { keyForSpec, passedBefore } from '../helpers/test-cache-sequencer.js'
import { realTmpDir } from '../helpers/tmp.js'

const parts = { vitestVersion: '5.1.0', projectName: 'node' }

/** A repo with a test, an import, a data file, a directory and the global inputs, with one pass recorded. */
function recordedRepo(prePush?: string) {
  const root = realTmpDir()
  const cache = join(root, '.test-cache')
  for (const [name, text] of Object.entries({ 'package.json': '{}', 'pnpm-lock.yaml': 'a', '.nvmrc': '24', 'vitest.config.ts': 'c', 'a.test.ts': 't', 'src/dep.ts': 'd', 'data/x.json': '{}' })) {
    mkdirSync(join(root, name, '..'), { recursive: true })
    writeFileSync(join(root, name), text)
  }
  mkdirSync(join(root, 'fixtures'))
  writeFileSync(join(root, 'fixtures/one'), '1')
  const key = () => resultKey('a.test.ts', envKey(prePush === undefined ? parts : { ...parts, prePush }), globalInputsHash(root, []))
  const inputs = snapshotInputs(root, { files: [join(root, 'data/x.json')], dirs: [join(root, 'fixtures')], exists: [join(root, 'maybe')] }, [join(root, 'a.test.ts'), join(root, 'src/dep.ts')])
  recordPass(cache, key(), { test: 'a.test.ts', inputs })
  return { root, cache, key }
}

describe('result lookup', () => {
  it('reuses a recorded pass when nothing changed', () => {
    const r = recordedRepo()
    expect(lookupPass(r.cache, r.key(), r.root)).toBe(true)
  })

  it.each([
    ['the test file', 'a.test.ts'],
    ['an imported file', 'src/dep.ts'],
    ['a file read through fs', 'data/x.json'],
    ['a directory listing', 'fixtures/two'],
    ['a path that was checked for existence', 'maybe'],
    ['a global input', 'package.json'],
  ])('does not reuse the pass when %s changes', (_label, path) => {
    const r = recordedRepo()
    writeFileSync(join(r.root, path), 'changed')
    expect(lookupPass(r.cache, r.key(), r.root)).toBe(false)
  })

  it('does not reuse the pass under another environment key', () => {
    const r = recordedRepo()
    expect(lookupPass(r.cache, resultKey('a.test.ts', envKey({ ...parts, vitestVersion: '5.2.0' }), globalInputsHash(r.root, [])), r.root)).toBe(false)
    expect(lookupPass(r.cache, resultKey('a.test.ts', envKey({ ...parts, projectName: 'unit-fast' }), globalInputsHash(r.root, [])), r.root)).toBe(false)
  })

  it('writes each entry by rename, leaving no temp file', () => {
    const r = recordedRepo()
    const dir = join(r.cache, 'results', r.key())
    const names = readdirSync(dir)
    expect(names).toHaveLength(1)
    expect(names[0]).toMatch(/^[0-9a-f]+\.json$/)
    expect(JSON.parse(readFileSync(join(dir, names[0] as string), 'utf8')).test).toBe('a.test.ts')
  })
})

// #1613: CI restores develop's .test-cache/results (actions/cache) into a checkout at another absolute path.
describe('records restored into another checkout', () => {
  /** Copies r's results/ into a fresh root holding the same files, the way actions/cache restores them. */
  function restoredCheckout() {
    const r = recordedRepo()
    const root = realTmpDir()
    for (const name of ['package.json', 'pnpm-lock.yaml', '.nvmrc', 'vitest.config.ts', 'a.test.ts', 'src/dep.ts', 'data/x.json', 'fixtures/one']) {
      mkdirSync(join(root, name, '..'), { recursive: true })
      writeFileSync(join(root, name), readFileSync(join(r.root, name)))
    }
    fs.cpSync(join(r.cache, 'results'), join(root, '.test-cache/results'), { recursive: true })
    return { root, cache: join(root, '.test-cache'), key: () => resultKey('a.test.ts', envKey(parts), globalInputsHash(root, [])) }
  }

  it('reuses the pass when the PR changed none of the recorded inputs', () => {
    const c = restoredCheckout()
    expect(lookupPass(c.cache, c.key(), c.root)).toBe(true)
  })

  it.each([
    ['the test file', 'a.test.ts'],
    ['an imported source file', 'src/dep.ts'],
    ['a data file the test read', 'data/x.json'],
  ])('reruns the test file when the PR changed %s', (_label, path) => {
    const c = restoredCheckout()
    writeFileSync(join(c.root, path), 'changed by the PR')
    expect(lookupPass(c.cache, c.key(), c.root)).toBe(false)
  })

  it('reruns the test file when the PR deleted a recorded input', () => {
    const c = restoredCheckout()
    rmSync(join(c.root, 'src/dep.ts'))
    expect(lookupPass(c.cache, c.key(), c.root)).toBe(false)
  })

  it('reruns a test file that has no record', () => {
    const c = restoredCheckout()
    expect(lookupPass(c.cache, resultKey('new.test.ts', envKey(parts), globalInputsHash(c.root, [])), c.root)).toBe(false)
  })
})

describe('keyForSpec', () => {
  // A run's other projects must not change a file's key: an affected run of .ts files alone has to find a full run's records.
  it('depends on its own project setup files, not on which other projects ran', () => {
    const { root } = recordedRepo()
    writeFileSync(join(root, 'node-setup.ts'), 'n')
    writeFileSync(join(root, 'components-setup.ts'), 'c')
    const node = { moduleId: join(root, 'a.test.ts'), project: { name: 'node', config: { setupFiles: ['node-setup.ts'] } } }
    const before = keyForSpec(node, '5.1.0', root)
    writeFileSync(join(root, 'components-setup.ts'), 'changed')
    expect(keyForSpec(node, '5.1.0', root)).toBe(before)
    writeFileSync(join(root, 'node-setup.ts'), 'changed')
    expect(keyForSpec(node, '5.1.0', root)).not.toBe(before)
  })
})

// #5552: DOCKETSHIP_PRE_PUSH makes the wall-clock tests skip (#1370), so the hook's run is the weaker one. A pass from a run that skipped nothing covers it; the reverse does not.
describe('passedBefore under DOCKETSHIP_PRE_PUSH (#5552)', () => {
  const specAt = (root: string) => ({ moduleId: join(root, 'a.test.ts'), project: { name: 'node', config: {} } })

  it('a pre-push run reuses a pass a run without DOCKETSHIP_PRE_PUSH recorded', () => {
    const r = recordedRepo()
    expect(passedBefore(r.cache, specAt(r.root), '5.1.0', r.root, '1')).toBe(true)
  })

  it('a pre-push run still reruns a file whose input changed since that pass', () => {
    const r = recordedRepo()
    writeFileSync(join(r.root, 'src/dep.ts'), 'changed')
    expect(passedBefore(r.cache, specAt(r.root), '5.1.0', r.root, '1')).toBe(false)
  })

  it('a pre-push run reuses its own pass', () => {
    const r = recordedRepo('1')
    expect(passedBefore(r.cache, specAt(r.root), '5.1.0', r.root, '1')).toBe(true)
  })

  it('a run without DOCKETSHIP_PRE_PUSH does not reuse a pass only a pre-push run recorded', () => {
    const r = recordedRepo('1')
    expect(passedBefore(r.cache, specAt(r.root), '5.1.0', r.root, undefined)).toBe(false)
  })
})

describe('recorder', () => {
  afterEach(() => stopRecording())

  it('puts a file read through node:fs into the record', () => {
    const dir = realTmpDir()
    writeFileSync(join(dir, 'in.txt'), 'x')
    startRecording('/t/a.test.ts')
    readFileSync(join(dir, 'in.txt'), 'utf8')
    fs.readdirSync(dir)
    fs.existsSync(join(dir, 'nope'))
    const record = finishRecording()
    expect(record?.files).toEqual([join(dir, 'in.txt')])
    expect(record?.dirs).toEqual([dir])
    expect(record?.exists).toEqual([join(dir, 'nope')])
    expect(record?.uncacheable).toBe(false)
  })

  it('marks a test that spawns a child process as uncacheable', () => {
    startRecording('/t/b.test.ts')
    execFileSync(process.execPath, ['-e', '0'])
    expect(finishRecording()?.uncacheable).toBe(true)
  })

  it('records stat, lstat and access as exists, sync and promise forms', async () => {
    const dir = realTmpDir()
    const p = join(dir, 'f.txt')
    writeFileSync(p, 'x')
    startRecording('/t/c.test.ts')
    fs.statSync(p)
    fs.lstatSync(join(dir, 'l'), { throwIfNoEntry: false })
    try {
      fs.accessSync(join(dir, 'a'))
    } catch {
      // absent on purpose
    }
    await fs.promises.stat(p)
    await fs.promises.lstat(join(dir, 'pl')).catch(() => undefined)
    await fs.promises.access(join(dir, 'pa')).catch(() => undefined)
    const record = finishRecording()
    expect(record?.exists.sort()).toEqual([p, join(dir, 'l'), join(dir, 'a'), join(dir, 'pl'), join(dir, 'pa')].sort())
    expect(record?.uncacheable).toBe(false)
  })

  it('records open, createReadStream and copyFile sources as files', async () => {
    const dir = realTmpDir()
    for (const n of ['o', 'r', 'c', 'po', 'pc']) writeFileSync(join(dir, n), 'x')
    startRecording('/t/d.test.ts')
    fs.closeSync(fs.openSync(join(dir, 'o'), 'r'))
    fs.createReadStream(join(dir, 'r')).destroy()
    fs.copyFileSync(join(dir, 'c'), join(dir, 'c2'))
    await (await fs.promises.open(join(dir, 'po'))).close()
    await fs.promises.copyFile(join(dir, 'pc'), join(dir, 'pc2'))
    const record = finishRecording()
    expect(record?.files.sort()).toEqual(['o', 'r', 'c', 'po', 'pc'].map((n) => join(dir, n)).sort())
  })

  it('marks cp, glob and opendir as uncacheable', async () => {
    const dir = realTmpDir()
    writeFileSync(join(dir, 'f'), 'x')
    const probes: Array<() => unknown> = [
      () => fs.cpSync(join(dir, 'f'), join(dir, 'g')),
      () => fs.globSync('*', { cwd: dir }),
      () => fs.glob('*', { cwd: dir }, () => undefined),
      () => fs.opendirSync(dir).closeSync(),
      () => fs.opendir(dir, (_e, d) => d?.closeSync()),
      () => fs.promises.cp(join(dir, 'f'), join(dir, 'h')),
      () => fs.promises.glob('*', { cwd: dir }),
      () => fs.promises.opendir(dir).then((d) => d.close()),
    ]
    for (const probe of probes) {
      // #1715: the copies read from `dir`, so `dir` stands in for the repo root.
      startRecording('/t/e.test.ts', dir)
      await probe()
      expect(finishRecording()?.uncacheable, probe.toString()).toBe(true)
    }
  })

  it('carries paths read earlier in the worker into later records, but not uncacheable', () => {
    const dir = realTmpDir()
    writeFileSync(join(dir, 'shared.txt'), 'x')
    startRecording('/t/first.test.ts')
    readFileSync(join(dir, 'shared.txt'))
    execFileSync(process.execPath, ['-e', '0'])
    expect(finishRecording()?.uncacheable).toBe(true)
    startRecording('/t/second.test.ts')
    const second = finishRecording()
    expect(second?.files).toEqual([join(dir, 'shared.txt')])
    expect(second?.uncacheable).toBe(false)
  })

  // The unit-fast project runs 596 files per worker with isolate: false. The module loader reads every source file a file imports, and each source
  // file is also in that file's import closure, so carrying it into a file that never imports it makes one src edit invalidate every later file.
  it('does not carry code files read earlier in the worker into later records, but keeps them in the file that read them', () => {
    const dir = realTmpDir()
    writeFileSync(join(dir, 'mod.ts'), 'export {}')
    writeFileSync(join(dir, 'data.md'), 'x')
    startRecording('/t/first.test.ts')
    readFileSync(join(dir, 'mod.ts'))
    fs.existsSync(join(dir, 'mod.js'))
    readFileSync(join(dir, 'data.md'))
    const first = finishRecording()
    expect(first?.files).toEqual([join(dir, 'mod.ts'), join(dir, 'data.md')])
    expect(first?.exists).toEqual([join(dir, 'mod.js')])
    startRecording('/t/second.test.ts')
    const second = finishRecording()
    expect(second?.files).toEqual([join(dir, 'data.md')])
    expect(second?.exists).toEqual([])
  })
})

// #1715: 24 git-fixture files spawned only `git` in a temp directory, so every PR ran them whatever it changed.
describe('recorder: git children and copies outside the repo (#1715)', () => {
  afterEach(() => stopRecording())

  const dirs = () => {
    const root = realTmpDir()
    const outside = realTmpDir()
    writeFileSync(join(root, 'f'), 'x')
    writeFileSync(join(outside, 'f'), 'x')
    return { root, outside }
  }
  const cacheable = async (root: string, run: () => unknown): Promise<boolean> => {
    startRecording('/t/g.test.ts', root)
    await run()
    return finishRecording()?.uncacheable === false
  }

  it('keeps a file cacheable when its children run git in a directory outside the repo', async () => {
    const { root, outside } = dirs()
    expect(await cacheable(root, () => execFileSync('git', ['--version'], { cwd: outside }))).toBe(true)
    expect(await cacheable(root, () => spawnSync('git', ['--version'], { cwd: outside }))).toBe(true)
    expect(await cacheable(root, () => promisify(execFile)('git', ['--version'], { cwd: outside }))).toBe(true)
    expect(await cacheable(root, () => execFileSync('git', ['--version'], { cwd: outside, env: { ...process.env, GIT_DIR: join(outside, '.git') } }))).toBe(true)
  })

  it('marks a git child uncacheable when it can read the repo', async () => {
    const { root, outside } = dirs()
    expect(await cacheable(root, () => execFileSync('git', ['--version']))).toBe(false)
    expect(await cacheable(root, () => execFileSync('git', ['--version'], { cwd: root }))).toBe(false)
    expect(await cacheable(root, () => execFileSync('git', ['-C', root, '--version'], { cwd: outside }))).toBe(false)
    expect(await cacheable(root, () => execFileSync('git', ['--version'], { cwd: outside, env: { ...process.env, GIT_DIR: join(root, '.git') } }))).toBe(false)
  })

  it('marks a shell command and a non-git child uncacheable wherever they run', async () => {
    const { root, outside } = dirs()
    expect(await cacheable(root, () => execSync('git --version', { cwd: outside }))).toBe(false)
    expect(await cacheable(root, () => spawnSync('git', ['--version'], { cwd: outside, shell: true }))).toBe(false)
    expect(await cacheable(root, () => execFileSync(process.execPath, ['-e', '0'], { cwd: outside }))).toBe(false)
  })

  it('keeps a file cacheable when it copies from outside the repo, and not when it copies from inside', async () => {
    const { root, outside } = dirs()
    expect(await cacheable(root, () => fs.cpSync(join(outside, 'f'), join(outside, 'g')))).toBe(true)
    expect(await cacheable(root, () => fs.promises.cp(join(outside, 'f'), join(outside, 'h')))).toBe(true)
    expect(await cacheable(root, () => fs.cpSync(join(root, 'f'), join(outside, 'i')))).toBe(false)
  })
})

describe('entry safety', () => {
  it('recordPass writes nothing when the inputs lack the test file itself', () => {
    const root = realTmpDir()
    recordPass(join(root, '.test-cache'), 'k', { test: 'a.test.ts', inputs: { 'file:src/dep.ts': 'x' } })
    expect(() => readdirSync(join(root, '.test-cache/results/k'))).toThrow()
  })

  it('lookupPass treats an entry without the test file as a miss', () => {
    const r = recordedRepo()
    const dir = join(r.cache, 'results', 'bad')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'x.json'), JSON.stringify({ test: 'a.test.ts', inputs: { 'file:src/dep.ts': 'd' } }))
    expect(lookupPass(r.cache, 'bad', r.root)).toBe(false)
  })

  it('editedSince reports a file input modified after the run started', () => {
    const r = recordedRepo()
    const start = Date.now()
    const inputs = { 'file:a.test.ts': 'x', 'exists:maybe': '0' }
    utimesSync(join(r.root, 'a.test.ts'), new Date(start - 5000), new Date(start - 5000))
    expect(editedSince(r.root, inputs, start)).toBe(false)
    utimesSync(join(r.root, 'a.test.ts'), new Date(start + 5000), new Date(start + 5000))
    expect(editedSince(r.root, inputs, start)).toBe(true)
  })
})

describe('reporter write loop', () => {
  it('logs a failed write once and does not throw', async () => {
    const r = recordedRepo()
    const runDir = realTmpDir()
    const saved = { ...process.env }
    const log: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((m: unknown) => void log.push(String(m)))
    try {
      process.env.DOCKETSHIP_TEST_CACHE_RUN_DIR = runDir
      process.env.DOCKETSHIP_TEST_CACHE_RUN_OWNER = String(process.pid)
      process.env.DOCKETSHIP_TEST_CACHE_RUN_START = String(Date.now() + 60_000)
      const mods = ['a.test.ts', 'b.test.ts'].map((n) => {
        const moduleId = join(r.root, n)
        writeFileSync(moduleId, 't')
        writeFileSync(join(runDir, recordFileName(moduleId)), JSON.stringify({ test: moduleId, files: [], dirs: [], exists: [], uncacheable: false }))
        return { moduleId, state: () => 'passed', project: { name: 'node', config: { setupFiles: [] }, vite: { environments: {} } } }
      })
      // The store path is a regular file, so mkdirSync inside recordPass throws.
      rmSync(join(r.root, '.test-cache'), { recursive: true, force: true })
      writeFileSync(join(r.root, '.test-cache'), 'not a dir')
      const reporter = new TestCacheReporter()
      reporter.onInit({ config: { root: r.root }, version: '5.1.0' } as never)
      await expect(reporter.onTestRunEnd(mods as never, [])).resolves.toBeUndefined()
    } finally {
      spy.mockRestore()
      process.env = saved
    }
    expect(log.filter((m) => m.startsWith('test cache: could not write records: '))).toHaveLength(1)
  })
})

describe('whole-worktree records for a file that spawns a child process', () => {
  /** A git repo with a tracked source file, an ignored build directory, and one test file. */
  function gitRepo() {
    const root = realTmpDir()
    for (const [name, text] of Object.entries({ 'package.json': '{}', 'pnpm-lock.yaml': 'a', '.nvmrc': '24', 'vitest.config.ts': 'c', '.gitignore': 'dist\nnode_modules\n.test-cache\n', 'spawn.test.ts': 't', 'src/dep.ts': 'd', 'dist/cli.js': 'b' })) {
      mkdirSync(join(root, name, '..'), { recursive: true })
      writeFileSync(join(root, name), text)
    }
    for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init']]) execFileSync('git', args, { cwd: root })
    return root
  }

  /** Runs the reporter over one passed, uncacheable module in `root`. `duringRun` edits the repo after the sequencer read the worktree. */
  async function reportUncacheablePass(root: string, duringRun: (root: string) => void = () => {}) {
    const runDir = realTmpDir()
    const saved = { ...process.env }
    const moduleId = join(root, 'spawn.test.ts')
    const mod = { moduleId, state: () => 'passed', project: { name: 'node', config: { setupFiles: [] }, vite: { environments: {} } } }
    try {
      process.env.DOCKETSHIP_TEST_CACHE_RUN_DIR = runDir
      process.env.DOCKETSHIP_TEST_CACHE_RUN_OWNER = String(process.pid)
      process.env.DOCKETSHIP_TEST_CACHE_RUN_START = String(Date.now() + 60_000)
      const before = treeMarker(root)
      if (before === null) delete process.env.DOCKETSHIP_TEST_CACHE_TREE_START
      else process.env.DOCKETSHIP_TEST_CACHE_TREE_START = before
      duringRun(root)
      delete process.env.DOCKETSHIP_PRE_PUSH
      writeFileSync(join(runDir, recordFileName(moduleId)), JSON.stringify({ test: moduleId, files: [], dirs: [], exists: [], uncacheable: true }))
      const reporter = new TestCacheReporter()
      reporter.onInit({ config: { root }, version: '5.1.0' } as never)
      await reporter.onTestRunEnd([mod] as never, [])
    } finally {
      process.env = saved
    }
    return () => passedBefore(join(root, '.test-cache'), mod, '5.1.0', root, undefined)
  }

  it('reuses the pass while the worktree holds the same files', async () => {
    const root = gitRepo()
    const passed = await reportUncacheablePass(root)
    expect(passed()).toBe(true)
  })

  it.each([
    ['a tracked file changes', (root: string) => writeFileSync(join(root, 'src/dep.ts'), 'changed')],
    ['an untracked file appears', (root: string) => writeFileSync(join(root, 'src/new.ts'), 'n')],
    ['a tracked file is deleted', (root: string) => rmSync(join(root, 'src/dep.ts'))],
    ['the test file changes', (root: string) => writeFileSync(join(root, 'spawn.test.ts'), 'changed')],
  ])('reruns the file when %s', async (_label, change) => {
    const root = gitRepo()
    const passed = await reportUncacheablePass(root)
    change(root)
    expect(passed()).toBe(false)
  })

  it('still reuses the pass when only an ignored file changes', async () => {
    const root = gitRepo()
    const passed = await reportUncacheablePass(root)
    writeFileSync(join(root, 'dist/cli.js'), 'rebuilt')
    expect(passed()).toBe(true)
  })

  it('writes no record when a repo file changed while the tests ran', async () => {
    const root = gitRepo()
    const passed = await reportUncacheablePass(root, (r) => writeFileSync(join(r, 'src/dep.ts'), 'edited mid-run'))
    expect(passed()).toBe(false)
  })

  it('still writes the record when a test rewrote a repo file with the same content', async () => {
    const root = gitRepo()
    const passed = await reportUncacheablePass(root, (r) => writeFileSync(join(r, 'src/dep.ts'), 'd'))
    expect(passed()).toBe(true)
  })

  it('writes no record outside a git repository', async () => {
    const root = gitRepo()
    rmSync(join(root, '.git'), { recursive: true })
    const passed = await reportUncacheablePass(root)
    expect(passed()).toBe(false)
  })
})

describe('pruning', () => {
  const DAY_MS = 24 * 60 * 60 * 1000

  it('keeps only the newest MAX_ENTRIES_PER_KEY entries of a key after a write', () => {
    const root = realTmpDir()
    const cache = join(root, '.test-cache')
    const dir = join(cache, 'results/k')
    const base = Date.now() - 100_000
    const total = MAX_ENTRIES_PER_KEY + 3
    for (let i = 0; i < total; i++) {
      const before = existsSync(dir) ? readdirSync(dir) : []
      recordPass(cache, 'k', { test: 'a.test.ts', inputs: { 'file:a.test.ts': `v${i}` } })
      // Entry i gets mtime base + i s, so "newest" is the highest i; the prune after write i+1 sees the true order.
      const added = readdirSync(dir).find((n) => !before.includes(n)) as string
      utimesSync(join(dir, added), new Date(base + i * 1000), new Date(base + i * 1000))
    }
    const values = readdirSync(dir).map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8')).inputs['file:a.test.ts'] as string)
    expect(values.sort()).toEqual(Array.from({ length: MAX_ENTRIES_PER_KEY }, (_, i) => `v${i + 3}`).sort())
  })

  it('keeps the entry it just wrote even when its mtime ties older entries', () => {
    const root = realTmpDir()
    const cache = join(root, '.test-cache')
    const stamp = new Date(Date.now() - 5_000)
    for (let i = 0; i <= MAX_ENTRIES_PER_KEY; i++) {
      recordPass(cache, 'k', { test: 'a.test.ts', inputs: { 'file:a.test.ts': `old${i}` } })
      for (const n of readdirSync(join(cache, 'results/k'))) utimesSync(join(cache, 'results/k', n), stamp, stamp)
    }
    const inputs = { 'file:a.test.ts': 'latest' }
    recordPass(cache, 'k', { test: 'a.test.ts', inputs })
    const names = readdirSync(join(cache, 'results/k')).filter((n) => n.endsWith('.json'))
    expect(names).toHaveLength(MAX_ENTRIES_PER_KEY)
    expect(names.map((n) => JSON.parse(readFileSync(join(cache, 'results/k', n), 'utf8')).inputs['file:a.test.ts'])).toContain('latest')
  })

  it('leaves another key and a key at or under the cap alone', () => {
    const root = realTmpDir()
    const cache = join(root, '.test-cache')
    for (let i = 0; i < MAX_ENTRIES_PER_KEY; i++) recordPass(cache, 'a', { test: 'a.test.ts', inputs: { 'file:a.test.ts': `v${i}` } })
    recordPass(cache, 'b', { test: 'b.test.ts', inputs: { 'file:b.test.ts': 'x' } })
    expect(readdirSync(join(cache, 'results/a'))).toHaveLength(MAX_ENTRIES_PER_KEY)
    expect(readdirSync(join(cache, 'results/b'))).toHaveLength(1)
  })

  it('removes run directories older than a day and leaves newer ones and other names', () => {
    const tmp = realTmpDir()
    const now = Date.now()
    const make = (name: string, ageMs: number) => {
      mkdirSync(join(tmp, name))
      writeFileSync(join(tmp, name, 'rec.json'), '{}')
      const t = new Date(now - ageMs)
      utimesSync(join(tmp, name), t, t)
    }
    make(`${RUN_DIR_PREFIX}old`, DAY_MS + 1000)
    make(`${RUN_DIR_PREFIX}fresh`, DAY_MS - 60_000)
    make('some-other-dir', DAY_MS * 5)
    pruneRunDirs(tmp, now)
    expect(readdirSync(tmp).sort()).toEqual([`${RUN_DIR_PREFIX}fresh`, 'some-other-dir'])
  })

  it('does not throw when the temp dir cannot be read', () => {
    expect(() => pruneRunDirs(join(realTmpDir(), 'missing'), Date.now())).not.toThrow()
  })
})

describe('resultCacheEnabled', () => {
  it('is on locally and off for CI without an opt-in, name filters, updates, shards and --no-cache', async () => {
    const { resultCacheEnabled } = await import('../../scripts/select-tests.js')
    expect(resultCacheEnabled({}, ['--maxWorkers=2'])).toBe(true)
    expect(resultCacheEnabled({ CI: '1' }, [])).toBe(false)
    // #1613: the CI workflow sets DOCKETSHIP_TEST_CACHE=1 after it restores develop's records.
    expect(resultCacheEnabled({ CI: '1', DOCKETSHIP_TEST_CACHE: '1' }, [])).toBe(true)
    expect(resultCacheEnabled({ CI: '1', DOCKETSHIP_TEST_CACHE: '1' }, ['--shard=1/2'])).toBe(false)
    for (const arg of ['-t', '--testNamePattern=x', '-u', '--update', '--shard=1/2', '--no-cache', '--coverage', '--coverage.enabled', '--reporter', '--reporter=json']) expect(resultCacheEnabled({}, [arg])).toBe(false)
  })

  // #5154: done-check sets CI=1 and DOCKETSHIP_DONE_CHECK=1 for every command, so `pnpm test:full` ran all 1278 files and hit its 10 minute stop.
  it('is on under done-check (CI=1, DOCKETSHIP_DONE_CHECK=1) for the pnpm test:full arguments, and off with --no-cache or a shard', async () => {
    const { resultCacheEnabled } = await import('../../scripts/select-tests.js')
    const doneCheck = { CI: '1', DOCKETSHIP_DONE_CHECK: '1' }
    expect(resultCacheEnabled(doneCheck, ['--all', '--maxWorkers=2'])).toBe(true)
    expect(resultCacheEnabled(doneCheck, ['--all', '--maxWorkers=2', '--no-cache'])).toBe(false)
    expect(resultCacheEnabled(doneCheck, ['--all', '--shard=1/2'])).toBe(false)
  })

  it('stays off in a GitHub Actions run, where CI=1 and DOCKETSHIP_DONE_CHECK is unset', async () => {
    const { resultCacheEnabled } = await import('../../scripts/select-tests.js')
    expect(resultCacheEnabled({ CI: '1', GITHUB_ACTIONS: 'true' }, ['--all', '--maxWorkers=2'])).toBe(false)
    expect(resultCacheEnabled({ CI: '1', DOCKETSHIP_DONE_CHECK: '' }, ['--all'])).toBe(false)
  })
})

// #2154: vitest clears its whole module cache directory when the running worktree's node_modules/.pnpm/lock.yaml hashes differently from the one the
// directory's _metadata.json records, so two worktrees on different lockfiles wiped each other's cache mid-run (ENOENT on a cached module).
describe('moduleCachePath', () => {
  const worktree = (lock: string | undefined) => {
    const root = realTmpDir()
    if (lock !== undefined) {
      mkdirSync(join(root, 'node_modules/.pnpm'), { recursive: true })
      writeFileSync(join(root, 'node_modules/.pnpm/lock.yaml'), lock)
    }
    return root
  }

  it('gives two worktrees with different lockfiles different directories under the main checkout, and the same lockfile one directory', () => {
    const main = realTmpDir()
    const a = moduleCachePath(main, worktree('lock-a'))
    expect(moduleCachePath(main, worktree('lock-b'))).not.toBe(a)
    expect(moduleCachePath(main, worktree('lock-a'))).toBe(a)
    expect(a.startsWith(join(main, '.test-cache', 'modules') + '/')).toBe(true)
  })

  it('names a directory for a worktree with no lockfile', () => {
    expect(moduleCachePath(realTmpDir(), worktree(undefined))).toMatch(/\.test-cache\/modules\/[0-9a-f]{8}$/)
  })
})

// #2218: each installed-lockfile hash has a directory under .test-cache/modules/, and nothing removed the directory of a lockfile no worktree uses any more.
describe('pruneModuleCaches', () => {
  const DAY_MS = 24 * 60 * 60 * 1000
  const now = Date.now()
  /** Makes `<main>/.test-cache/modules/<hash>/entry` and sets the directory's mtime `ageDays` before `now`. */
  const moduleDir = (main: string, hash: string, ageDays: number) => {
    const dir = join(main, '.test-cache', 'modules', hash)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'entry.js'), 'x')
    const when = new Date(now - ageDays * DAY_MS)
    utimesSync(dir, when, when)
    return dir
  }

  it('removes module directories with an old mtime and keeps the ones with a recent mtime', () => {
    const main = realTmpDir()
    const old = moduleDir(main, 'aaaaaaaa', 30)
    const recent = moduleDir(main, 'bbbbbbbb', 1)
    const running = join(main, '.test-cache', 'modules', 'cccccccc')
    pruneModuleCaches(main, running, now)
    expect(existsSync(old)).toBe(false)
    expect(existsSync(recent)).toBe(true)
  })

  it('never removes the directory named for the running worktree, however old its mtime', () => {
    const main = realTmpDir()
    const running = moduleDir(main, 'dddddddd', 400)
    const old = moduleDir(main, 'eeeeeeee', 400)
    pruneModuleCaches(main, running, now)
    expect(existsSync(running)).toBe(true)
    expect(existsSync(old)).toBe(false)
  })

  it('leaves results/ alone and does not throw when modules/ is missing', () => {
    const main = realTmpDir()
    mkdirSync(join(main, '.test-cache', 'results', 'k'), { recursive: true })
    const results = join(main, '.test-cache', 'results')
    const when = new Date(now - 400 * DAY_MS)
    utimesSync(results, when, when)
    expect(() => pruneModuleCaches(main, join(main, '.test-cache', 'modules', 'ffffffff'), now)).not.toThrow()
    expect(existsSync(join(results, 'k'))).toBe(true)
  })
})
