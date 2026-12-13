// docketship#134: `docketship github-app check` prints each registered repo's missing App permission and exits 1.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runGithubAppCheck } from '../../src/cli/commands/github-app-check.js'
import { createTokenBroker } from '../../src/github-app/token-broker.js'
import { fakeGithub, rsaKeyPair, type FakeInstallation } from '../helpers/fake-github-app.js'
import { tmpDir } from '../helpers/tmp.js'

function run(installations: FakeInstallation[], trackers: string[]) {
  const dir = tmpDir('docketship-app-check-')
  const registry = join(dir, 'projects.json')
  writeFileSync(registry, JSON.stringify(trackers.map((tracker, i) => ({ name: `p${i}`, dir: `/work/p${i}`, tracker }))))
  const now = () => Date.parse('2026-12-13T12:00:00Z')
  const broker = createTokenBroker({ appId: 7, privateKey: rsaKeyPair().privateKey, fetch: fakeGithub(installations, now).fetch, now, log: () => {} })
  const lines: string[] = []
  const io = { out: (l: string) => void lines.push(l), err: (l: string) => void lines.push(l), broker }
  return { lines, exit: () => runGithubAppCheck(['--registry', registry, '--config', join(dir, 'none.json')], io) }
}

describe('docketship github-app check (#134)', () => {
  it('exits 1 and prints the missing permission with the settings URL for a repo whose installation lacks actions', async () => {
    const t = run([{ id: 1, login: 'o', permissions: { contents: 'write', pull_requests: 'write', issues: 'write', statuses: 'read' } }], ['github o/r', 'github stranger/x'])
    expect(await t.exit()).toBe(1)
    const text = t.lines.join('\n')
    expect(text).toContain('fail o/r: the installation lacks actions: write')
    expect(text).toContain('https://github.com/settings/apps/docketship-test/permissions')
    expect(text).toContain('fail stranger/x')
    expect(text).toContain('https://github.com/apps/docketship-test/installations/new')
  })

  it('exits 0 when every registered repo passes', async () => {
    const t = run([{ id: 1, login: 'o', permissions: { contents: 'write', pull_requests: 'write', issues: 'write', actions: 'write', statuses: 'read' } }], ['github o/r'])
    expect(await t.exit()).toBe(0)
    expect(t.lines[0]).toMatch(/^ok o\/r/)
  })
})
