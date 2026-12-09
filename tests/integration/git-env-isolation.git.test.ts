import { execFileSync, spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { realTmpDir } from '../helpers/tmp.js'

// 2026-10-17: the suite ran from a pre-push hook in a linked worktree. git exports GIT_DIR to that hook, every
// fixture's git call inherited it, and the fixtures pushed their commits to the real develop and main.

function tempDir(prefix: string): string {
  const dir = realTmpDir(prefix)
  return dir
}
describe('git calls inside the suite', () => {
  it('resolve a fresh repo to its own .git', () => {
    const repo = tempDir('git-env-probe-')
    execFileSync('git', ['init', '-q'], { cwd: repo })
    expect(execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo, encoding: 'utf8' }).trim()).toBe(join(repo, '.git'))
  })

  it('ignore a GIT_DIR exported by the process that started vitest', () => {
    const outside = tempDir('git-env-outside-')
    execFileSync('git', ['init', '-q', '--bare'], { cwd: outside })
    const before = readdirSync(join(outside, 'refs', 'heads'))
    const root = fileURLToPath(new URL('../..', import.meta.url))
    const run = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'tests/integration/git-env-isolation.git.test.ts', '-t', 'resolve a fresh repo'], {
      cwd: root,
      env: { ...process.env, GIT_DIR: outside },
      encoding: 'utf8',
    })
    expect(run.status, run.stdout + run.stderr).toBe(0)
    expect(readdirSync(join(outside, 'refs', 'heads'))).toEqual(before)
    // #1762: the step starts a second test-runner process; the 5 s default is sized for one test body and a loaded host takes longer to boot vitest.
  }, 60_000)
})
