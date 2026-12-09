// Story #1235: a machine with no bridge needs the picker-update job without the bridge job, and
// without a bridge token. install-bridge.sh always rendered both plists and demanded a token.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { git } from '../helpers/git-fixture.js'
import { realTmpDir } from '../helpers/tmp.js'

const repoRoot = resolve(import.meta.dirname, '../..')
const installer = join(repoRoot, 'launchd/install-picker-update.sh')

/** The main checkout is the first `worktree` entry, whichever worktree this test runs from. */
function mainCheckout(): string {
  const porcelain = git(repoRoot, 'worktree', 'list', '--porcelain')
  return (porcelain.split('\n')[0] ?? '').slice('worktree '.length)
}

function programArguments(plist: string): string[] {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? ''
  return [...array.matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1] ?? '')
}

function render(args: string[] = []): { update: string; stdout: string; agents: string; home: string } {
  const home = realTmpDir('install-picker-update-')
  // No DOCKETSHIP_TOKEN: a machine with no bridge has no token to mint one for.
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home }
  delete env.DOCKETSHIP_TOKEN
  const stdout = execFileSync('bash', [installer, ...args], { encoding: 'utf8', env })
  const agents = join(home, 'Library/LaunchAgents')
  return { update: readFileSync(join(agents, 'com.docketship.docketship-update.plist'), 'utf8'), stdout, agents, home }
}

function envValue(plist: string, key: string): string | undefined {
  return new RegExp(`<key>${key}</key>\\s*<string>(.*?)</string>`).exec(plist)?.[1]
}

describe('launchd/install-picker-update.sh', () => {
  it('renders only the update job, pointed at the picker-live worktree, and needs no bridge token', () => {
    const { update, agents } = render()
    const live = join(mainCheckout(), '.worktrees/picker-live')

    expect(programArguments(update).slice(1)).toEqual([join(live, 'launchd/update.ts')])
    expect(envValue(update, 'PICKER_QUIET_MS')).toBe(String(5 * 60_000))
    expect(/<key>StartInterval<\/key>\s*<integer>(\d+)<\/integer>/.exec(update)?.[1]).toBe('15')
    expect(existsSync(join(agents, 'com.docketship.docketship-bridge.plist'))).toBe(false)
  })

  it('writes no PICKER_RESTART_CMD, since the updater restarts no bridge', () => {
    const { update } = render()
    expect(envValue(update, 'PICKER_RESTART_CMD')).toBeUndefined()
  })

  it('rejects the retired --no-restart argument', () => {
    expect(() => render(['--no-restart'])).toThrow()
  })

  it('prints the launchctl commands and never loads the job itself', () => {
    const { stdout, home } = render()
    expect(stdout).toContain(`launchctl bootstrap gui/$(id -u) ${join(home, 'Library/LaunchAgents/com.docketship.docketship-update.plist')}`)
    expect(stdout).toContain('did not load the job')
  })

  it('rejects an unknown argument instead of rendering a plist', () => {
    expect(() => render(['--restart-please'])).toThrow()
  })
})
