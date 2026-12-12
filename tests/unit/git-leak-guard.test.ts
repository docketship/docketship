import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkCommitMessage, checkEmail, checkForbiddenPath } from '../../scripts/git-leak-guard.js'
import { tmpDir } from '../helpers/tmp.js'

const GUARD = resolve(import.meta.dirname, '../../scripts/git-leak-guard.ts')

function runGit(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): { status: number; stdout: string; stderr: string } {
  const cleanEnv = { ...env }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) delete cleanEnv[key]
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', env: cleanEnv })
  return { status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

describe('scripts/git-leak-guard.ts', () => {
  it('blocks forbidden file paths while allowing .env.example and normal source files', () => {
    expect(checkForbiddenPath('state.sqlite')).toBe('forbidden-sqlite')
    expect(checkForbiddenPath('state.sqlite-wal')).toBe('forbidden-sqlite')
    expect(checkForbiddenPath('certs/prod.pem')).toBe('forbidden-key')
    expect(checkForbiddenPath('.env')).toBe('forbidden-env')
    expect(checkForbiddenPath('.env.local')).toBe('forbidden-env')
    expect(checkForbiddenPath('.env.example')).toBeNull()
    expect(checkForbiddenPath('scratch-123.log')).toBe('forbidden-scratch-log')
    expect(checkForbiddenPath('MISTAKES.md')).toBe('forbidden-private-doc')
    expect(checkForbiddenPath('src/core/model.ts')).toBeNull()
  })

  it('blocks personal email domains and denylist emails while allowing GitHub noreply addresses', () => {
    const personal = ['person', 'gmail.com'].join('@')
    const denied = ['person', 'secretorg.example'].join('@')
    const noreply = ['12345+dev', 'users.noreply.github.com'].join('@')
    expect(checkEmail(personal, [])).toMatch(/personal-email/)
    expect(checkEmail(denied, ['secretorg'])).toBe('denylist-email')
    expect(checkEmail(noreply, ['secretorg'])).toBeNull()
    expect(checkEmail(personal, [], true)).toBeNull()
  })

  // The guard tells contributors to commit as their GitHub noreply address, which embeds their login. A denylist that
  // lists that login (a person adding their own name) must not reject the address the guard asks for.
  it('accepts a GitHub noreply address even when its login is a denylist term', () => {
    const noreply = ['12345+secretlogin', 'users.noreply.github.com'].join('@')
    expect(checkEmail(noreply, ['secretlogin'])).toBeNull()
  })

  it('blocks secrets, private paths, tailnet hosts, and denylist terms in commit messages', () => {
    expect(checkCommitMessage('feat: clean public change', ['secretorg'])).toEqual([])
    expect(checkCommitMessage('fix: mention secretorg in commit', ['secretorg'])).toContain('denylist')
    expect(checkCommitMessage(`fix: host mybox.tail1234.${'ts.net'}`, [])).toContain('tailnet-host')
    expect(checkCommitMessage(`fix: read ${'/Users'}/alice/ok`, [])).toEqual([])
    expect(checkCommitMessage(`fix: read ${'/Users'}/privateuser/code`, [])).toContain('user-path')
  })

  it('--staged rejects a staged file containing a denylist term or forbidden path and passes when clean', () => {
    const repo = tmpDir('git-leak-guard-repo-')
    const denylist = join(repo, 'deny.txt')
    writeFileSync(denylist, 'SecretClientOrg\n')
    expect(runGit(repo, ['init', '-q', '-b', 'main']).status).toBe(0)
    expect(runGit(repo, ['config', 'user.name', 'Test User']).status).toBe(0)
    expect(runGit(repo, ['config', 'user.email', '12345+test@users.noreply.github.com']).status).toBe(0)

    writeFileSync(join(repo, 'ok.ts'), 'export const value = 1\n')
    expect(runGit(repo, ['add', 'ok.ts']).status).toBe(0)
    const ok = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', GUARD, '--staged'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, DOCKETSHIP_LEAK_DENYLIST: denylist },
    })
    expect(ok.status).toBe(0)

    writeFileSync(join(repo, 'bad.ts'), 'export const org = "SecretClientOrg"\n')
    expect(runGit(repo, ['add', 'bad.ts']).status).toBe(0)
    const bad = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', GUARD, '--staged'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, DOCKETSHIP_LEAK_DENYLIST: denylist },
    })
    expect(bad.status).toBe(1)
    expect(bad.stderr).toContain('denylist')
  })
})
