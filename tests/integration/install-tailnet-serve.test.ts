// Story #631: the tailnet-serve LaunchAgent runs from the docketship picker-live worktree, not the retired claude-conductor checkout.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { realTmpDir } from '../helpers/tmp.js'

const repoRoot = resolve(import.meta.dirname, '../..')
const installer = join(repoRoot, 'launchd/install-tailnet-serve.sh')
const label = 'com.docketship.tailnet-serve'

function programArguments(plist: string): string[] {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? ''
  return [...array.matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1] ?? '')
}

function render(): { dest: string; plist: string; stdout: string; home: string } {
  const home = realTmpDir('install-tailnet-serve-')
  const stdout = execFileSync('bash', [installer], { encoding: 'utf8', env: { ...process.env, HOME: home } })
  const dest = join(home, 'Library/LaunchAgents', `${label}.plist`)
  return { dest, plist: readFileSync(dest, 'utf8'), stdout, home }
}

describe('launchd/install-tailnet-serve.sh', () => {
  it('writes a LaunchAgent labelled com.docketship.tailnet-serve', () => {
    const { plist } = render()
    expect(/<key>Label<\/key>\s*<string>(.*?)<\/string>/.exec(plist)?.[1]).toBe(label)
  })

  it('runs launchd/tailnet-serve.ts from the picker-live worktree of this checkout', () => {
    const { plist } = render()
    const args = programArguments(plist)
    const script = args[1] ?? ''
    expect(script.endsWith('/.worktrees/picker-live/launchd/tailnet-serve.ts')).toBe(true)
    expect(existsSync(join(repoRoot, 'launchd/tailnet-serve.ts'))).toBe(true)
    expect(plist).toMatch(/<key>WorkingDirectory<\/key>\s*<string>[^<]*\/\.worktrees\/picker-live<\/string>/)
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
