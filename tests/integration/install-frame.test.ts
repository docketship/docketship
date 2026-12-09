// FRAME-3 (#1469): the frame LaunchAgent runs `docketship frame` from the picker-live worktree, restarts it after a kill, and is never loaded by the installer.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { realTmpDir } from '../helpers/tmp.js'

const repoRoot = resolve(import.meta.dirname, '../..')
const installer = join(repoRoot, 'launchd/install-frame.sh')
const label = 'com.docketship.docketship-frame'

function programArguments(plist: string): string[] {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? ''
  return [...array.matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1] ?? '')
}

function render(): { dest: string; plist: string; stdout: string; home: string } {
  const home = realTmpDir('install-frame-')
  const stdout = execFileSync('bash', [installer], { encoding: 'utf8', env: { ...process.env, HOME: home } })
  const dest = join(home, 'Library/LaunchAgents', `${label}.plist`)
  return { dest, plist: readFileSync(dest, 'utf8'), stdout, home }
}

describe('launchd/install-frame.sh', () => {
  it('writes a LaunchAgent labelled com.docketship.docketship-frame', () => {
    const { plist } = render()
    expect(/<key>Label<\/key>\s*<string>(.*?)<\/string>/.exec(plist)?.[1]).toBe(label)
  })

  it('runs `frame` from dist/cli.js in the picker-live worktree of this checkout', () => {
    const { plist } = render()
    const args = programArguments(plist)
    expect(args[1]?.endsWith('/.worktrees/picker-live/dist/cli.js')).toBe(true)
    expect(args.slice(2, 3)).toEqual(['frame'])
    expect(plist).toMatch(/<key>WorkingDirectory<\/key>\s*<string>[^<]*\/\.worktrees\/picker-live<\/string>/)
  })

  it('restarts the listener after it exits: RunAtLoad, KeepAlive and a 10 s throttle', () => {
    const { plist } = render()
    expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/)
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/)
    expect(plist).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/)
  })

  // FRAME-13 (#1727): the installer owns the kiosk token the frame server reads with --token-file.
  it('writes a random 600 token file once, keeps it on re-run, passes --token-file to the job and prints the kiosk URL', () => {
    const first = render()
    const tokenFile = join(first.home, '.config/docketship/frame-token')
    const token = readFileSync(tokenFile, 'utf8').trim()
    expect(token).toMatch(/^[0-9a-f]{32,}$/)
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
    expect(programArguments(first.plist).slice(2)).toEqual(['frame', '--token-file', tokenFile])
    expect(first.stdout).toMatch(new RegExp(`http://\\S+:8975/\\?k=${token}\\n`))
    const again = execFileSync('bash', [installer], { encoding: 'utf8', env: { ...process.env, HOME: first.home } })
    expect(readFileSync(tokenFile, 'utf8').trim()).toBe(token)
    expect(again).toContain(`?k=${token}`)
    expect(first.plist).not.toContain(token)
  })

  it('holds no token and logs under ~/.claude/conductor-state', () => {
    const { plist, home } = render()
    expect(plist).not.toMatch(/TOKEN|API_KEY/)
    expect(plist).toContain(`${home}/.claude/conductor-state/docketship-frame.stdout.log`)
    expect(plist).toContain(`${home}/.claude/conductor-state/docketship-frame.stderr.log`)
  })

  it('leaves no placeholder in the rendered plist and never names the claude-conductor checkout', () => {
    const { plist, stdout } = render()
    expect(plist).not.toMatch(/__[A-Z_]+__/)
    expect(plist + stdout).not.toContain('claude-conductor')
  })

  // plutil ships with macOS only; the Linux CI runners skip this one.
  it.skipIf(!existsSync('/usr/bin/plutil'))('produces a plist that plutil accepts', () => {
    const { dest } = render()
    expect(execFileSync('/usr/bin/plutil', ['-lint', dest], { encoding: 'utf8' })).toContain('OK')
  })

  it('writes the plist without the executable bit and prints the load commands without running them', () => {
    const { dest, stdout } = render()
    expect(statSync(dest).mode & 0o111).toBe(0)
    expect(stdout).toContain(`launchctl bootstrap gui/$(id -u) ${dest}`)
  })
})
