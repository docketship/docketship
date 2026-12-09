// #4396: a thread's GitHub write must not run when the App token lookup fails, and the lookup must resolve without `docketship` on PATH.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NO_INSTALLATION } from '../../packages/hub/src/github.js'
import { DEFAULT_TEMPLATE_DIR, ghGetCommand, ghTokenCommand, retargetNode, ruleVars, sandboxUpCommand, verifyLiveCommand } from '../../src/templates/templates.js'
import { tmpDir } from '../helpers/tmp.js'
import { reproMessage } from '../../src/templates/briefs.js'
import { issueOption } from '../helpers/start-fixtures.js'

afterEach(() => {
  vi.unstubAllEnvs()
})

const script = (path: string, body: string): string => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

/** The write command form exactly as the rendered work rules print it. */
const writeForm = (rules: string): string => {
  const form = /`(app_token=\$\([^`]*gh \.\.\.)`/.exec(rules)?.[1]
  if (form === undefined) throw new Error('the work rules hold no `app_token=$(...) ... gh ...` command form')
  return form
}

/**
 * Runs the rendered form with `lookup` as the token command. PATH holds a fake `gh` and nothing else.
 * `ZDOTDIR` points zsh at an empty directory (#4497): a developer's `~/.zshenv` that prepends `~/.local/bin` to PATH
 * otherwise puts the real `gh` ahead of the fake one, and the fake never records the token.
 * `HOME` points there too: bash reads `~/.bashrc` when its stdin is a socket, and a developer's one changes PATH.
 */
function runForm(shell: string, lookup: string, prelude = ''): { ghRan: string | null; status: number | null } {
  const dir = tmpDir('gh-token-form-')
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const mark = join(dir, 'gh-ran')
  script(join(bin, 'gh'), `echo "token=$GH_TOKEN args=$*" > '${mark}'`)
  vi.stubEnv('DOCKETSHIP_GH_TOKEN_COMMAND', script(join(dir, 'lookup'), lookup))
  const command = writeForm(ruleVars().workRules).replace('<owner/repo>', 'o/r').replace('gh ...', 'gh api repos/o/r/issues/1 -X PATCH')
  const zdotdir = join(dir, 'zdotdir')
  mkdirSync(zdotdir)
  const run = spawnSync(shell, ['-c', `${prelude}${command}`], { env: { PATH: bin, GH_TOKEN: 'stored-login', ZDOTDIR: zdotdir, HOME: zdotdir }, encoding: 'utf8' })
  return { ghRan: existsSync(mark) ? readFileSync(mark, 'utf8').trim() : null, status: run.status }
}

// zsh is the shell the #4291 thread ran in; a CI runner may not have it.
const SHELLS = ['/bin/sh', '/bin/bash', '/bin/zsh'].filter((shell) => existsSync(shell))

describe.each(SHELLS)('#4396: the rendered gh write form in %s', (shell) => {
  it.each([
    ['fails and prints nothing', 'exit 1'],
    ['is not found', 'exit 127'],
    ['prints nothing and exits 0', 'exit 0'],
    ['prints a blank line and exits 0', 'echo'],
    ['prints text and then fails', 'echo ghs_partial\nexit 1'],
  ])('does not run gh when the lookup %s', (_case, lookup) => {
    const result = runForm(shell, lookup)
    expect(result.ghRan).toBeNull()
    expect(result.status).not.toBe(0)
  })

  it('does not run gh under `set -e`, or with a token left over from an earlier command', () => {
    expect(runForm(shell, 'exit 1', 'set -e; ').ghRan).toBeNull()
    expect(runForm(shell, 'exit 1', 'app_token=ghs_stale; ').ghRan).toBeNull()
  })

  it('runs gh with the looked-up token, not the stored login, when the lookup prints one', () => {
    expect(runForm(shell, 'echo ghs_app')).toEqual({ ghRan: 'token=ghs_app args=api repos/o/r/issues/1 -X PATCH', status: 0 })
  })
})

describe('#4396: the work rules call docketship by a path', () => {
  const packaged = (): string => {
    for (const name of ['DOCKETSHIP_GH_TOKEN_COMMAND', 'DOCKETSHIP_GH_GET']) vi.stubEnv(name, '')
    return ruleVars().workRules
  }

  it('the token command runs in a shell with an empty PATH', () => {
    const dir = tmpDir('gh-token-path-')
    writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}')
    writeFileSync(join(dir, 'cli.js'), 'process.stdout.write(process.argv.slice(2).join(" "))')
    const command = ghTokenCommand({}, pathToFileURL(join(dir, 'templates.js')))
    const run = spawnSync('/bin/sh', ['-c', `${command} o/r`], { env: { PATH: join(dir, 'empty') }, encoding: 'utf8' })
    expect(run.stdout).toBe('gh-token o/r')
    expect(run.status).toBe(0)
  })

  it('the rendered rules hold that command for both the token lookup and the hub read', () => {
    const rules = packaged()
    expect(writeForm(rules)).toContain(`app_token=$(${ghTokenCommand({})} <owner/repo>)`)
    expect(rules).toContain(`\`${ghGetCommand({})} <owner/repo> issues|issue <n>|pulls|pull <n>|checks <n>\``)
  })

  it("a thread on another machine gets the same form on its own PATH's node", () => {
    expect(writeForm(retargetNode(packaged()))).toMatch(/^app_token=\$\(node \S*cli\.js'? gh-token <owner\/repo>\)/)
  })

  it('the repro step names its two commands by path', () => {
    // #4453: step 3 differs for a flux repo, so the check reads the rendered brief of another repo, not the template.
    const repro = reproMessage({ ...issueOption, url: 'https://github.com/docketship/docketship/issues/7' })
    expect(repro).toContain(`\`${verifyLiveCommand()}\`, against \`${sandboxUpCommand()}\``)
    for (const command of [verifyLiveCommand({}), sandboxUpCommand({})]) expect(command).toMatch(/\/cli\.js'? /)
  })

  it('no template tells a thread to run a bare `docketship` command', () => {
    const bare = readdirSync(DEFAULT_TEMPLATE_DIR)
      .filter((file) => file.endsWith('.md'))
      .flatMap((file) => [...readFileSync(join(DEFAULT_TEMPLATE_DIR, file), 'utf8').matchAll(/(?:`|\$\()docketship [a-z][a-z -]*/g)].map((match) => `${file}: ${match[0]}`))
    expect(bare).toEqual([])
  })
})

describe('#4396: the rules say when a write may use the stored login', () => {
  const rules = (): string => ruleVars().workRules

  it('allows plain gh only after the lookup reports no App installation, in the words the hub uses', () => {
    expect(rules()).toContain(`Only a lookup that fails with \`${NO_INSTALLATION}\``)
    expect(rules()).toContain('plain `gh`')
  })

  it('keeps merges and approvals on the stored login', () => {
    expect(rules()).toMatch(/Merges and approvals stay with [A-Z][\w ]*'s login/)
  })
})
