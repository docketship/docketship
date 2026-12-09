// #2348: an installer prints the commands that retire a job installed earlier under another reverse-DNS prefix, and removes nothing itself.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { realTmpDir } from '../helpers/tmp.js'

const repoRoot = resolve(import.meta.dirname, '../..')

function install(home: string): { status: number | null; stdout: string } {
  const result = spawnSync('bash', [join(repoRoot, 'launchd', 'install-t3-health.sh')], { encoding: 'utf8', env: { ...process.env, HOME: home } })
  return { status: result.status, stdout: result.stdout }
}

describe('installer output for a job installed under another label (#2348)', () => {
  it('prints bootout and rm for the other-prefix plist, and leaves that plist in place', () => {
    const home = realTmpDir('other-labels-')
    const agents = join(home, 'Library/LaunchAgents')
    mkdirSync(agents, { recursive: true })
    const other = join(agents, 'com.example.t3-health.plist')
    writeFileSync(other, '')
    const { status, stdout } = install(home)
    expect(status).toBe(0)
    expect(stdout).toContain('Another label already runs this job')
    expect(stdout).toContain(`launchctl bootout gui/$(id -u) ${other}`)
    expect(stdout).toContain(`rm ${other}`)
    expect(existsSync(other)).toBe(true)
  })

  it('prints nothing about other labels when only the com.docketship plist exists', () => {
    const { status, stdout } = install(realTmpDir('other-labels-none-'))
    expect(status).toBe(0)
    expect(stdout).not.toContain('Another label')
  })

  it('does not treat a different job with a shared suffix as the same job', () => {
    const home = realTmpDir('other-labels-suffix-')
    const agents = join(home, 'Library/LaunchAgents')
    mkdirSync(agents, { recursive: true })
    writeFileSync(join(agents, 'com.example.my-t3-health.plist'), '')
    expect(install(home).stdout).not.toContain('Another label')
  })
})
