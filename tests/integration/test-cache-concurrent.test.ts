// #2154: two worktrees whose installed lockfile (node_modules/.pnpm/lock.yaml) differs share one main-checkout `.test-cache`. Vitest clears the module cache
// directory when the lockfile hash in its _metadata.json differs from the running worktree's, so one worktree's run removed modules another run was importing (ENOENT).
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { realTmpDir } from '../helpers/tmp.js'

const repo = resolve(import.meta.dirname, '../..')
const helper = join(repo, 'tests/helpers/test-cache.ts')

/** A fixture worktree: its own lockfile, a module the test imports, and a config that takes the cache path from the shared helper. */
function fixtureWorktree(mainRoot: string, lock: string): string {
  const root = realTmpDir('cache-wt-')
  writeFileSync(join(root, 'package.json'), '{"type":"module"}')
  mkdirSync(join(root, 'node_modules/.pnpm'), { recursive: true })
  writeFileSync(join(root, 'node_modules/.pnpm/lock.yaml'), lock)
  // The lockfile text is also the module's value, so each worktree's cached entries have names no other worktree writes.
  writeFileSync(join(root, 'dep.ts'), `export const answer = ${JSON.stringify(lock)}\n`)
  writeFileSync(join(root, 'a.test.ts'), `import { expect, it } from 'vitest'\nimport { answer } from './dep.ts'\nit('imports a module', () => { expect(answer).toBe(${JSON.stringify(lock)}) })\n`)
  writeFileSync(
    join(root, 'vitest.config.ts'),
    `import { moduleCachePath } from ${JSON.stringify(helper)}\nexport default { test: { fsModuleCache: true, fsModuleCachePath: moduleCachePath(${JSON.stringify(mainRoot)}, process.cwd()) } }\n`
  )
  return root
}

const entries = (cacheRoot: string): string[] => {
  const dir = join(cacheRoot, '.test-cache', 'modules')
  // Entries sit in modules/<lockfile hash>/ or, before the fix, directly in modules/.
  const names = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? names(join(d, e.name)).map((n) => `${e.name}/${n}`) : e.name.startsWith('_') || e.name === 'CACHEDIR.TAG' || e.name.startsWith('.tmp-') ? [] : [e.name]))
  return existsSync(dir) ? names(dir).sort() : []
}

function runVitest(cwd: string): Promise<{ code: number | null; out: string }> {
  return new Promise((done) => {
    const child = spawn(join(repo, 'node_modules/.bin/vitest'), ['run', '--maxWorkers=1'], { cwd, env: { ...process.env, CI: '', DOCKETSHIP_TEST_CACHE: '', DOCKETSHIP_TEST_CACHE_RUN_DIR: '' } })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('close', (code) => done({ code, out }))
  })
}

describe('shared module cache across worktrees', () => {
  it('keeps the entries one worktree wrote when a worktree with a different lockfile runs', async () => {
    const main = realTmpDir('cache-main-')
    const a = fixtureWorktree(main, 'lockfile-a\n')
    const b = fixtureWorktree(main, 'lockfile-b\n')
    expect((await runVitest(a)).code).toBe(0)
    const afterA = entries(main)
    expect(afterA.length).toBeGreaterThan(0)
    expect((await runVitest(b)).code).toBe(0)
    expect(entries(main)).toEqual(expect.arrayContaining(afterA))
  }, 120_000)

  it('lets runs from worktrees with different lockfiles overlap without failing or removing entries', async () => {
    const main = realTmpDir('cache-main-')
    const a = fixtureWorktree(main, 'lockfile-a\n')
    const b = fixtureWorktree(main, 'lockfile-b\n')
    let seen: string[] = []
    for (let round = 0; round < 3; round++) {
      const results = await Promise.all([runVitest(a), runVitest(b)])
      for (const r of results) {
        expect(r.out).not.toContain('ENOENT')
        expect(r.out).toContain('1 passed')
        expect(r.code).toBe(0)
      }
      expect(entries(main)).toEqual(expect.arrayContaining(seen))
      seen = entries(main)
    }
  }, 120_000)
})
