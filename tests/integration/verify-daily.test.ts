import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runAuditDaily } from '../../src/cli/commands/audit-daily-cli.js'
import { parseArgs } from '../../src/cli.js'
import { DEFAULT_REPO_POLICY } from '../../src/core/model.js'
import { setRepoAliases } from '../../src/core/repo-alias.js'
import type { RegistryProject } from '../../src/config/registry.js'
import type { DriveSnapshot } from '../../src/sandbox/drive-snapshot.js'
import { FakeFilingGh } from '../helpers/fake-filing-gh.js'
import { VERIFY_REGRESSIONS_EPIC } from '../../src/github-writes/story-epics.js'
import { tmpDir } from '../helpers/tmp.js'
import { runVerifyDaily, type DailyObservation } from '../../src/cli/commands/verify-daily-cli.js'

// docketship#951: `docketship verify-daily <repo>` drives every mapped feature on the develop head, prints one line per feature, files one issue per
// regressed feature (never a second while the first is open) and records the run for the audit-daily digest (#900).

const NOW = new Date('2026-10-31T09:00:00Z')
const registry: RegistryProject[] = [{ name: 'docketship', dir: '/x/docketship', tracker: 'github docketship/docketship' }]

const file = (name: string, covers: string, journeys: string): { feature: string; text: string } => ({
  feature: name,
  text: `# ${name}\n\n## Covers\n\n${covers}\n\n## Journeys\n\n${journeys}\n\n## End state\n\nRows render.\n`,
})
const snapshot: DriveSnapshot = {
  url: 'http://127.0.0.1:8974/',
  rows: [{ key: 'story:acme/widgets#5', id: '#5', title: 'A story', state: 'Ready', section: 'you:ready', actions: [{ op: 'start', text: 'Start', disabled: false }] }],
  banners: [],
}
const observation = (over: Partial<DailyObservation> = {}): DailyObservation => ({
  head: 'abc1234def',
  features: [
    file('work-graph', '- actions: start', '- rows: rows >= 1'),
    file('steer-thread', '- actions: stop', '- stop-offered: action stop'),
    file('old-feature', '- actions: vanished', '- rows: rows >= 1'),
  ],
  source: { actions: ['start', 'stop'], subcommands: ['verify-daily'] },
  snapshot,
  ...over,
})

/** #4312: a `gh` that keeps issues in memory and answers the filing calls (`issue list`, `issue create` under a parent, the related lookup and the Related patch). */
function fakeGh() {
  const filing = new FakeFilingGh('docketship/docketship', 2000)
  return { issues: filing.issues, epics: filing.epics, calls: filing.calls, github: filing.port, seedEpic: (title: string, number: number) => filing.seedEpic(title, number) }
}

/** Every record directory a harness made, for the last test's check that none outlives its test. */
const recordDirs: string[] = []

function harness(over: Partial<Parameters<typeof runVerifyDaily>[1]> = {}) {
  const out: string[] = []
  const err: string[] = []
  const gh = fakeGh()
  const recordDir = tmpDir('verify-daily-test-')
  recordDirs.push(recordDir)
  const io = { out: (t: string) => out.push(t), err: (t: string) => err.push(t), now: NOW, registry, recordDir, gh: gh.github, observe: async () => observation(), ...over }
  return { out, err, gh, recordDir, io }
}

describe('docketship verify-daily', () => {
  it('parses `verify-daily` as a command', () => {
    expect(parseArgs(['verify-daily', 'docketship/docketship', '--dry-run'])).toEqual({ command: 'verify-daily', args: ['docketship/docketship', '--dry-run'] })
  })

  // docketship#3339: the launchd job still passes `docketship/docketship` after the private repo is renamed; the config's `repoAliases` resolves it to the registry's renamed entry.
  it('resolves the old slug to the renamed registry entry when the config lists the rename', async () => {
    setRepoAliases([{ from: 'docketship/docketship', to: 'docketship/docketship-dev' }])
    try {
      const { out, err, io } = harness({ registry: [{ name: 'docketship', dir: '/x/docketship', tracker: 'github docketship/docketship-dev' }] })
      expect(await runVerifyDaily(['docketship/docketship', '--dry-run'], io)).toBe(0)
      expect(err.join('')).not.toContain('not tracked')
      expect(out.join('').trim().split('\n')).toHaveLength(3)
    } finally {
      setRepoAliases([])
    }
  })

  it('prints one pass, drift, harness or regression line per mapped feature on --dry-run, and touches neither GitHub nor the record', async () => {
    const { out, gh, recordDir, io } = harness()
    expect(await runVerifyDaily(['docketship/docketship', '--dry-run'], io)).toBe(0)
    const lines = out.join('').trim().split('\n')
    expect(lines).toHaveLength(3)
    expect(lines[0]).toMatch(/^work-graph: pass /)
    expect(lines[1]).toMatch(/^steer-thread: regression /)
    expect(lines[2]).toMatch(/^old-feature: drift /)
    expect(gh.calls).toEqual([])
    expect(readdirSync(recordDir)).toEqual([])
  })

  it('resolves the owner the story names to the registry entry that tracks the same repository name', async () => {
    const { out, io } = harness()
    expect(await runVerifyDaily(['example-owner/docketship', '--dry-run'], io)).toBe(0)
    expect(out.join('')).toContain('work-graph: pass')
  })

  it('exits 1 for a repo no registry entry tracks, and prints the usage line for a missing repo', async () => {
    const unknown = harness()
    expect(await runVerifyDaily(['acme/unknown', '--dry-run'], unknown.io)).toBe(1)
    expect(unknown.err.join('')).toContain('no registry entry tracks acme/unknown')
    const extra = harness()
    expect(await runVerifyDaily(['docketship/docketship', 'acme/other'], extra.io)).toBe(1)
    expect(extra.err.join('')).toContain('usage: docketship verify-daily')
    const epicWithoutRepo = harness()
    expect(await runVerifyDaily(['--epic', '3'], epicWithoutRepo.io)).toBe(1)
    expect(epicWithoutRepo.err.join('')).toContain('usage: docketship verify-daily')
  })

  // docketship#3292: with no operand the run takes its repos from the registry, so no repo is named in the code.
  it('with no operand drives every registry entry that tracks a GitHub repo, prefixes each line with its repo, and records one file per repo', async () => {
    const repos: Array<[string, string]> = []
    const two: RegistryProject[] = [
      { name: 'one', dir: '/x/one', tracker: 'github acme/one' },
      { name: 'local', dir: '/x/local' },
      { name: 'two', dir: '/x/two', tracker: 'github acme/two' },
    ]
    const { out, recordDir, io } = harness({ registry: two, observe: async (project, repo) => { repos.push([project.dir, repo]); return observation() } })
    expect(await runVerifyDaily([], io)).toBe(0)
    expect(repos).toEqual([['/x/one', 'acme/one'], ['/x/two', 'acme/two']])
    const lines = out.join('').trim().split('\n')
    expect(lines.filter((l) => l.startsWith('acme/one work-graph: pass'))).toHaveLength(1)
    expect(lines.filter((l) => l.startsWith('acme/two work-graph: pass'))).toHaveLength(1)
    expect(readdirSync(recordDir).sort()).toEqual(['acme__one.json', 'acme__two.json'])
  })

  it('with no operand, a repo that fails to drive exits 1 after the other repos ran', async () => {
    const two: RegistryProject[] = [{ name: 'one', dir: '/x/one', tracker: 'github acme/one' }, { name: 'two', dir: '/x/two', tracker: 'github acme/two' }]
    const seen: string[] = []
    const { err, io } = harness({ registry: two, observe: async (_p, repo) => { seen.push(repo); if (repo === 'acme/one') throw new Error('checkout missing'); return observation() } })
    expect(await runVerifyDaily(['--dry-run'], io)).toBe(1)
    expect(seen).toEqual(['acme/one', 'acme/two'])
    expect(err.join('')).toContain('verify-daily could not drive acme/one: checkout missing')
  })

  it('with no operand and an empty registry, exits 1 and names the registry', async () => {
    const { err, io } = harness({ registry: [] })
    expect(await runVerifyDaily(['--dry-run'], io)).toBe(1)
    expect(err.join('')).toContain('no registry entry tracks a GitHub repo')
  })

  it('drives the git ref --ref names instead of origin/develop, so a branch can be checked before it merges', async () => {
    const refs: Array<string | undefined> = []
    const { io } = harness({ observe: async (_project, _repo, _log, ref) => { refs.push(ref); return observation() } })
    await runVerifyDaily(['docketship/docketship', '--dry-run', '--ref', 'abc1234'], io)
    await runVerifyDaily(['docketship/docketship', '--dry-run'], io)
    expect(refs).toEqual(['abc1234', undefined])
  })

  it('files under the verify regressions epic, creating it once, when no --epic is given', async () => {
    const { gh, io } = harness()
    expect(await runVerifyDaily(['docketship/docketship'], io)).toBe(0)
    expect(gh.epics).toHaveLength(1)
    expect(gh.epics[0]?.title).toBe(VERIFY_REGRESSIONS_EPIC.title)
    expect(gh.issues[0]?.parent).toBe(gh.epics[0]?.number)
    expect(await runVerifyDaily(['docketship/docketship'], io)).toBe(0)
    expect(gh.epics).toHaveLength(1)
    expect(gh.issues).toHaveLength(1)
  })

  it('files one issue for a regressed feature under the epic, and a second run files nothing while the first is open', async () => {
    const { out, gh, io } = harness()
    gh.seedEpic('EPIC: the one --epic names', 1055)
    expect(await runVerifyDaily(['docketship/docketship', '--epic', '1055'], io)).toBe(0)
    expect(gh.issues).toHaveLength(1)
    const filed = gh.issues[0]!
    expect(filed.title).toContain('steer-thread')
    expect(filed.body).toContain('<!-- verify-daily:steer-thread -->')
    expect(filed.parent).toBe(1055)
    expect(filed.body).toMatch(/\n## Related\n/)
    expect(out.join('')).toContain('filed #2000 for steer-thread')

    out.length = 0
    expect(await runVerifyDaily(['docketship/docketship', '--epic', '1055'], io)).toBe(0)
    expect(gh.issues).toHaveLength(1)
    expect(out.join('')).toContain('open #2000 for steer-thread')
  })

  it('files nothing for drift or harness results, since one PR fixes those', async () => {
    const { gh, io } = harness({ observe: async () => observation({ snapshot: { error: 'Chromium is missing' } }) })
    expect(await runVerifyDaily(['docketship/docketship'], io)).toBe(0)
    expect(gh.issues).toEqual([])
  })

  it('writes the run as a record that audit-daily reads into its two new measures', async () => {
    const { gh, recordDir, io } = harness()
    await runVerifyDaily(['docketship/docketship'], io)
    const files = readdirSync(recordDir)
    expect(files).toEqual(['docketship__docketship.json'])
    const record = JSON.parse(readFileSync(join(recordDir, files[0]!), 'utf8')) as { at: string; head: string; results: Array<{ feature: string; verdict: string }> }
    expect(record.head).toBe('abc1234def')
    expect(record.results.map((r) => r.verdict)).toEqual(['pass', 'regression', 'drift'])

    const body: string[] = []
    const posted = await runAuditDaily(['--dry-run'], {
      out: (t) => body.push(t),
      err: () => undefined,
      now: new Date('2026-10-31T10:00:00Z'),
      registry,
      verifyDir: recordDir,
      load: async () => ({ threads: [], ledger: [], prs: [], issues: [], merged: [], policy: DEFAULT_REPO_POLICY }),
      threads: () => ({ verdicts: [], ok: true, counts: { working: 0, 'waiting-on-person': 0, 'typed-wait': 0, tidy: 0, hand: 0, unknown: 0, inconsistent: 0, silent: 0 } }),
    })
    expect(posted).toBe(0)
    const text = body.join('')
    expect(text).toContain('mapped features failing on develop')
    expect(text).toMatch(/mapped features failing on develop\s+2 \(steer-thread, old-feature\)\s+0\s+over/)
    expect(text).toContain('fix: PRs within 7 days of the story they fix')
    expect(gh.calls.length).toBeGreaterThan(0)
  })

  // Keep this test last: it reads what the tests above left behind.
  it('leaves no record directory behind from the tests above it', () => {
    expect(recordDirs.length).toBeGreaterThan(0)
    expect(recordDirs.filter((dir) => existsSync(dir))).toEqual([])
  })
})
