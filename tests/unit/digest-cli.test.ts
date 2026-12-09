// docketship#4096: `docketship digest --repo <owner/repo>` prints the repo's daily status from the hub store, read-only, with no LLM call and no network call.
// The fixture is a real temp-file hub store (the hub's own adapter writes it), so the digest's queries run against the hub's real tables.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { openDigestStore } from '../../src/adapters/digest-store.ts'
import { openHubStore } from '../../src/adapters/hub-store.ts'
import { runDigest } from '../../src/cli/commands/digest-cli.ts'
import type { ScorecardMetric } from '../../src/core/scorecard.ts'
import { tmpDir } from '../helpers/tmp.ts'

const NOW = new Date('2026-11-28T15:00:00Z')
const REPO = 'acme/app'

const day = (repo: string, dayText: string, metric: ScorecardMetric, hits: number, total: number, sumMs = 0) => ({ eventKey: `${metric}:${repo}:${dayText}`, repo, day: dayText, metric, hits, total, sumMs })

const row = (key: string, repo: string, section: string, hidden = false) => ({ key, data: { key, repo, hidden, presentation: { section } }, deadlineAt: null })

const launch = (id: string, subjectKey: string, status: 'launched' | 'failed' | 'dismissed', attemptedAt: string) => ({
  id: `launch:${id}`,
  threadId: id,
  subject: subjectKey,
  rule: 'launch',
  status,
  data: { threadId: id, subjectKey, attemptedAt, createdAt: attemptedAt },
})

/** A hub store file holding two repos: `acme/app` (the one the digest asks for) and `acme/other` (rows that must not leak into it). */
function fixtureStore(): string {
  const path = join(tmpDir('digest-'), 'hub.sqlite')
  const store = openHubStore({ path })
  for (const d of [
    // today
    day(REPO, '2026-11-28', 'hands-off-merge', 3, 4),
    day(REPO, '2026-11-28', 'fix-first-try', 1, 2),
    day(REPO, '2026-11-28', 'answer-time', 0, 2, 2_400_000),
    // the 14 days before today: 2026-11-14 to 2026-11-27
    day(REPO, '2026-11-27', 'hands-off-merge', 8, 10),
    day(REPO, '2026-11-20', 'hands-off-merge', 9, 10),
    day(REPO, '2026-11-25', 'fix-first-try', 6, 10),
    day(REPO, '2026-11-26', 'answer-time', 0, 2, 3_600_000),
    // 15 days before today: outside the normal
    day(REPO, '2026-11-13', 'hands-off-merge', 0, 5),
    // another repo
    day('acme/other', '2026-11-28', 'hands-off-merge', 5, 5),
  ]) store.scorecard.add(d)
  store.upsert('rows', [
    row('story:acme/app#1', REPO, 'needs-you'),
    row('story:acme/app#2', REPO, 'needs-you'),
    row('pr:acme/app#3', REPO, 'running'),
    row('story:acme/app#4', REPO, 'running', true),
    row('story:acme/other#1', 'acme/other', 'done'),
  ])
  store.upsert('ledger', [
    launch('t1', 'story:acme/app#1', 'launched', '2026-11-28T09:00:00.000Z'),
    launch('t2', 'story:acme/app#2', 'dismissed', '2026-11-28T00:00:00.000Z'),
    launch('t3', 'story:acme/app#3', 'failed', '2026-11-28T10:00:00.000Z'),
    launch('t4', 'story:acme/app#4', 'launched', '2026-11-27T23:59:59.000Z'),
    launch('t5', 'story:acme/other#1', 'launched', '2026-11-28T11:00:00.000Z'),
    launch('t6', 'story:xacme/app#9', 'launched', '2026-11-28T11:30:00.000Z'),
  ])
  store.close()
  return path
}

async function run(argv: string[], now = NOW) {
  let out = ''
  let err = ''
  const code = await runDigest(argv, {
    out: (text) => (out += text),
    err: (text) => (err += text),
    now: () => now,
    exists: existsSync,
    readJson: () => undefined,
    open: (path) => openDigestStore(path),
  })
  return { code, out, err }
}

const EXPECTED = [
  'docketship digest: acme/app, 2026-11-28 (UTC)',
  '',
  'Autonomy: today, and the 14 days before it',
  '  hands-off merge  3 of 4 (75%)        normal 85% (17 of 20)',
  '  fix first try    1 of 2 (50%)        normal 60% (6 of 10)',
  '  answer time      20m over 2 answers  normal 30m over 2 answers',
  '  merge reverted   no events           normal no events',
  '',
  'Rows by section',
  '  needs-you  2',
  '  running    1',
  '',
  'Launches since 00:00 UTC: 2',
  '',
].join('\n')

describe('docketship digest (docketship#4096)', () => {
  it('prints the four rates against the 14-day normal, rows by section and launches since midnight, and exits 0', async () => {
    const result = await run(['--repo', REPO, '--hub-store', fixtureStore()])
    expect(result).toEqual({ code: 0, out: EXPECTED, err: '' })
  })

  it('prints byte-identical output twice from the same store', async () => {
    const path = fixtureStore()
    const first = await run(['--repo', REPO, '--hub-store', path])
    const second = await run(['--repo', REPO, '--hub-store', path])
    expect(second.out).toBe(first.out)
    expect(first.out.length).toBeGreaterThan(0)
  })

  it('reads the repo case-insensitively', async () => {
    const result = await run(['--repo', 'Acme/App', '--hub-store', fixtureStore()])
    expect(result.code).toBe(0)
    expect(result.out).toContain('hands-off merge  3 of 4 (75%)')
  })

  it('prints a block with no events for a repo the store holds nothing for', async () => {
    const result = await run(['--repo', 'acme/empty', '--hub-store', fixtureStore()])
    expect(result.code).toBe(0)
    expect(result.out).toContain('  hands-off merge  no events   normal no events\n')
    expect(result.out).toContain('  answer time      no answers  normal no answers\n')
    expect(result.out).toContain('Rows by section\n  none\n')
    expect(result.out).toContain('Launches since 00:00 UTC: 0\n')
  })

  it('exits 1 and prints the store path it looked for when the store is missing', async () => {
    const missing = join(tmpDir('digest-missing-'), 'none', 'hub.sqlite')
    const result = await run(['--repo', REPO, '--hub-store', missing])
    expect(result.code).toBe(1)
    expect(result.out).toBe('')
    expect(result.err).toContain(missing)
    expect(existsSync(missing)).toBe(false)
  })

  it('exits 2 with the usage when --repo is missing or is not owner/repo', async () => {
    for (const argv of [[], ['--repo', 'nonsense'], ['--repo', REPO, 'extra']]) {
      const result = await run(argv)
      expect(result.code).toBe(2)
      expect(result.err).toContain('usage: docketship digest --repo <owner/repo>')
    }
  })

  it('leaves the store unchanged', async () => {
    const path = fixtureStore()
    const before = openHubStore({ path, readOnly: true })
    const seqBefore = before.changedSince('rows', 0, 100).cursor
    before.close()
    await run(['--repo', REPO, '--hub-store', path])
    const after = openHubStore({ path, readOnly: true })
    expect(after.changedSince('rows', 0, 100).cursor).toBe(seqBefore)
    after.close()
  })
})
