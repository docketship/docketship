import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { realTmpDir } from '../helpers/tmp.js'

describe('launchd/install-verify-daily.sh', () => {
  const repoRoot = resolve(import.meta.dirname, '../..')
  const installer = join(repoRoot, 'launchd/install-verify-daily.sh')
  const label = 'com.docketship.verify-daily'

  function run(args: string[] = []): { home: string; dest: string; stdout: string } {
    const home = realTmpDir('install-verify-daily-')
    const stdout = execFileSync('bash', [installer, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home } })
    return { home, dest: join(home, 'Library/LaunchAgents', `${label}.plist`), stdout }
  }

  function programArguments(plist: string): string[] {
    const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? ''
    return [...array.matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1] ?? '')
  }

  it('writes a LaunchAgent that runs `verify-daily` over the registry from the picker-live worktree: no repo operand, no --epic', () => {
    const { dest } = run()
    const plist = readFileSync(dest, 'utf8')
    expect(/<key>Label<\/key>\s*<string>(.*?)<\/string>/.exec(plist)?.[1]).toBe(label)
    const args = programArguments(plist)
    expect(args).toHaveLength(3)
    expect(args[1]?.endsWith('/.worktrees/picker-live/dist/cli.js')).toBe(true)
    expect(args[2]).toBe('verify-daily')
    expect(plist).not.toMatch(/__[A-Z_]+__/)
  })

  it('fires once a day: one StartCalendarInterval dict with Hour and Minute, and no RunAtLoad or StartInterval', () => {
    const plist = readFileSync(run().dest, 'utf8')
    const interval = /<key>StartCalendarInterval<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(plist)?.[1] ?? ''
    expect([...interval.matchAll(/<key>(.*?)<\/key>/g)].map((m) => m[1])).toEqual(['Hour', 'Minute'])
    expect(plist).not.toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/)
    expect(plist).not.toMatch(/<key>StartInterval<\/key>/)
  })

  it('rejects an argument other than --dry-run, including an epic number, and writes nothing', () => {
    const home = realTmpDir('install-verify-daily-')
    const r = spawnSync('bash', [installer, '1055'], { encoding: 'utf8', env: { ...process.env, HOME: home } })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('usage:')
    expect(existsSync(join(home, 'Library'))).toBe(false)
  })

  it('never loads the job, and the plist passes plutil -lint', () => {
    const { dest, stdout } = run()
    expect(stdout).toContain('This script did not load the job')
    expect(stdout).toContain(`launchctl bootstrap gui/$(id -u) ${dest}`)
    if (existsSync('/usr/bin/plutil')) {
      expect(execFileSync('/usr/bin/plutil', ['-lint', dest], { encoding: 'utf8' })).toContain('OK')
    }
  })

  it('--dry-run prints the plist path and the schedule, and writes nothing', () => {
    const { home, dest, stdout } = run(['--dry-run'])
    expect(stdout).toContain(dest)
    expect(stdout).toMatch(/daily at \d{2}:\d{2} local time/)
    expect(stdout).toMatch(/cli\.js verify-daily$/m)
    expect(existsSync(dest)).toBe(false)
    expect(existsSync(join(home, 'Library'))).toBe(false)
  })
})
