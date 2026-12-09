import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { copyFixture, fixtureTemplate, git, gitWithEnv, type FixtureGit } from '../helpers/git-fixture.ts'
import { realTmpDir } from '../helpers/tmp.js'

const cleanup: string[] = []
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function buildRepo(dir: string, g: FixtureGit): void {
  g(['init', '-q', '-b', 'main'], dir)
  writeFileSync(join(dir, 'a.txt'), 'a')
  g(['add', '.'], dir)
  g(['commit', '-q', '-m', 'seed'], dir)
}

describe('fixtureTemplate with a damaged cached template', () => {
  it('rebuilds a template whose .git/HEAD was deleted (macOS temp cleanup removes untouched files)', () => {
    const key = `damaged-template-${process.pid}-${Date.now()}`
    const template = fixtureTemplate(key, buildRepo)
    cleanup.push(template)
    rmSync(join(template, '.git', 'HEAD'))

    const again = fixtureTemplate(key, buildRepo)

    expect(again).toBe(template)
    expect(existsSync(join(template, '.git', 'HEAD'))).toBe(true)
    const dest = realTmpDir('fixture-copy-')
    copyFixture(again, dest)
    expect(existsSync(join(dest, '.git', 'HEAD'))).toBe(true)
  })
})

describe('git(cwd, ...args)', () => {
  it('runs git in cwd and returns trimmed stdout', () => {
    const dir = realTmpDir('git-helper-')
    git(dir, 'init', '-q', '-b', 'trunk')
    expect(git(dir, 'rev-parse', '--git-dir')).toBe('.git')
    expect(git(dir, 'symbolic-ref', '--short', 'HEAD')).toBe('trunk')
  })

  it('throws with git stderr in the message when git fails', () => {
    const dir = realTmpDir('git-helper-')
    expect(() => git(dir, 'rev-parse', 'no-such-ref')).toThrow(/no-such-ref/)
  })

  it('commits in a repo with no user.name or user.email configured', () => {
    const dir = realTmpDir('git-helper-')
    git(dir, 'init', '-q', '-b', 'trunk')
    writeFileSync(join(dir, 'a.txt'), 'a')
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'seed')
    expect(git(dir, 'log', '-1', '--format=%an <%ae>')).toBe('test <test@example.com>')
  })
})

describe('gitWithEnv(cwd, env, ...args)', () => {
  it('passes env to the git child on top of the test identity', () => {
    const dir = realTmpDir('git-helper-')
    git(dir, 'init', '-q', '-b', 'trunk')
    writeFileSync(join(dir, 'a.txt'), 'a')
    git(dir, 'add', '-A')
    gitWithEnv(dir, { GIT_AUTHOR_NAME: 'other' }, 'commit', '-q', '-m', 'seed')
    expect(git(dir, 'log', '-1', '--format=%an|%cn')).toBe('other|test')
  })
})
