// Story #719: the t3-health LaunchAgent runs every 60s from the docketship picker-live worktree and is never loaded by the installer.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { realTmpDir } from '../helpers/tmp.js'

const repoRoot = resolve(import.meta.dirname, '../..')
const installer = join(repoRoot, 'launchd/install-t3-health.sh')
const label = 'com.docketship.t3-health'

function programArguments(plist: string): string[] {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? ''
  return [...array.matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1] ?? '')
}

function render(): { dest: string; plist: string; stdout: string; home: string } {
  const home = realTmpDir('install-t3-health-')
  const stdout = execFileSync('bash', [installer], { encoding: 'utf8', env: { ...process.env, HOME: home } })
  const dest = join(home, 'Library/LaunchAgents', `${label}.plist`)
  return { dest, plist: readFileSync(dest, 'utf8'), stdout, home }
}

describe('launchd/install-t3-health.sh', () => {
  it('writes a LaunchAgent labelled com.docketship.t3-health', () => {
    const { plist } = render()
    expect(/<key>Label<\/key>\s*<string>(.*?)<\/string>/.exec(plist)?.[1]).toBe(label)
  })

  it('runs launchd/t3-health.ts from the picker-live worktree of this checkout', () => {
    const { plist } = render()
    const script = programArguments(plist)[1] ?? ''
    expect(script.endsWith('/.worktrees/picker-live/launchd/t3-health.ts')).toBe(true)
    expect(existsSync(join(repoRoot, 'launchd/t3-health.ts'))).toBe(true)
    expect(plist).toMatch(/<key>WorkingDirectory<\/key>\s*<string>[^<]*\/\.worktrees\/picker-live<\/string>/)
  })

  it('runs at load and every 60 seconds, logging under ~/.claude/conductor-state', () => {
    const { plist, home } = render()
    expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/)
    expect(plist).toMatch(/<key>StartInterval<\/key>\s*<integer>60<\/integer>/)
    expect(plist).toContain(`${home}/.claude/conductor-state/t3-health.stdout.log`)
    expect(plist).toContain(`${home}/.claude/conductor-state/t3-health.stderr.log`)
  })

  it('never names the claude-conductor checkout', () => {
    const { plist, stdout } = render()
    expect(plist).not.toContain('claude-conductor')
    expect(stdout).not.toContain('claude-conductor')
  })

  it('leaves no placeholder in the rendered plist', () => {
    const { plist } = render()
    expect(plist).not.toMatch(/__[A-Z_]+__/)
  })

  // plutil ships with macOS only; the Linux CI runners skip this one.
  it.skipIf(!existsSync('/usr/bin/plutil'))('produces a plist that plutil accepts', () => {
    const { dest } = render()
    const out = execFileSync('/usr/bin/plutil', ['-lint', dest], { encoding: 'utf8' })
    expect(out).toContain('OK')
  })

  it('writes the plist without the executable bit and prints the load commands without running them', () => {
    const { dest, stdout } = render()
    expect(statSync(dest).mode & 0o111).toBe(0)
    expect(stdout).toContain(`launchctl bootstrap gui/$(id -u) ${dest}`)
  })
})
