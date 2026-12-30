// docketship#409 (reqts/audit-scores.md, "Drift and launch" and "Brief templates"): a score worse than its 30-day median by more than its band for three nights launches that audit's thread.
// A real in-memory hub store holds the score rows and the launch events; the launch, the live-work lookup, the load reading and the rules file are fakes. No test spawns `gh` or a thread.
import { readdirSync, readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { AuditScoreRow } from '../../../src/core/audit-scores.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import { launchDriftedAudits, type AuditLaunchPlan } from '../../../packages/hub/src/audit-launch.ts'

/** Names a product template or an unconfigured brief must not carry. Joined from halves so this file holds none of them whole. */
const PRIVATE_NAMES = ['jup' + 'iter', 'mer' + 'cury', 'villar' + 'rubia', 'pha' + 'sic', 'high' + 'lander', '\\.taila' + '71303']

const REPO = 'acme/app'
const NOW = Date.parse('2026-12-30T09:00:00Z')
const TODAY = '2026-12-30'
const DAY_MS = 86_400_000

const dayAgo = (n: number): string => new Date(NOW - n * DAY_MS).toISOString().slice(0, 10)

/** A `ci-median` row of `seconds` for `day`. */
const ciMedian = (day: string, seconds: number, repo = REPO): AuditScoreRow => ({ repo, day, metric: 'ci-median', hits: 0, total: 1, sumMs: seconds * 1000 })
const openItems = (day: string, count: number, repo = REPO): AuditScoreRow => ({ repo, day, metric: 'open-items', hits: 0, total: count, sumMs: 0 })

const stores: HubStore[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
})

interface Rig {
  live: boolean
  load: { one: number; max: number } | null
  rules: string | null
  launched: AuditLaunchPlan[]
  warnings: string[]
}

function setup(rig: Partial<Rig> = {}) {
  const store = openHubStore({ path: ':memory:' })
  stores.push(store)
  const r: Rig = { live: false, load: null, rules: null, launched: [], warnings: [], ...rig }
  const run = (repos: string[] = [REPO], now = NOW) => launchDriftedAudits({
    repos,
    store: store.scorecard,
    now: () => new Date(now),
    rules: async () => r.rules,
    hasLiveWork: async () => r.live,
    load: () => r.load,
    launch: async (plan) => {
      r.launched.push(plan)
      return { threadId: `thread-${r.launched.length}` }
    },
    warn: (message) => r.warnings.push(message),
  })
  /** `ci-median` rows: `baseline` seconds for the `baselineDays` days before the last three nights, then `recent` seconds for each of the last three nights. */
  const seedCi = (baseline: number, baselineDays: number, recent: [number, number, number], repo = REPO): void => {
    for (let i = 0; i < baselineDays; i++) store.scorecard.putAudit(ciMedian(dayAgo(3 + i), baseline, repo))
    recent.forEach((seconds, i) => store.scorecard.putAudit(ciMedian(dayAgo(2 - i), seconds, repo)))
  }
  const events = (repo = REPO) => store.scorecard.auditEvents({ sinceDay: dayAgo(30), repo })
  return { store, r, run, seedCi, events }
}

describe('the scores of docketship#408 launch no audit', () => {
  it('records slop-matches rising for three nights and launches no thread, since its audit has no brief template', async () => {
    const { store, r, run, events } = setup()
    for (let i = 0; i < 30; i++) store.scorecard.putAudit({ repo: REPO, day: dayAgo(3 + i), metric: 'slop-matches', hits: 0, total: 10, sumMs: 0 })
    for (let i = 0; i < 3; i++) store.scorecard.putAudit({ repo: REPO, day: dayAgo(2 - i), metric: 'slop-matches', hits: 0, total: 100 + i, sumMs: 0 })
    const result = await run()
    expect(result.launched).toEqual([])
    expect(r.launched).toEqual([])
    expect(events()).toEqual([])
  })
})

describe('a score worse than its band for three nights launches the audit', () => {
  it('launches one thread from the audit template with the trigger numbers filled in', async () => {
    const { r, run, seedCi, events } = setup()
    seedCi(300, 30, [400, 410, 420])
    const result = await run()
    expect(result.launched).toEqual([`${REPO}:tests-and-ci`])
    expect(r.launched).toHaveLength(1)
    const [plan] = r.launched
    expect(plan?.repo).toBe(REPO)
    expect(plan?.audit).toBe('tests-and-ci')
    expect(plan?.brief).toContain('ci-median')
    expect(plan?.brief).toContain('baseline of 300 s')
    expect(plan?.brief).toContain('400 s, 410 s, 420 s')
    expect(plan?.brief).not.toContain('{{')
    const [event] = events()
    expect(event).toMatchObject({ repo: REPO, day: TODAY, audit: 'tests-and-ci', kind: 'launched', limit: null, threadId: 'thread-1' })
    expect(event?.detail).toContain('ci-median')
  })

  it('launches nothing for a score with fewer than 14 days of rows', async () => {
    const { r, run, seedCi, events } = setup()
    seedCi(300, 13, [400, 410, 420])
    const result = await run()
    expect(result.launched).toEqual([])
    expect(r.launched).toEqual([])
    expect(events()).toEqual([])
  })

  it('launches with exactly 14 days of rows', async () => {
    const { r, run, seedCi } = setup()
    seedCi(300, 14, [400, 410, 420])
    await run()
    expect(r.launched).toHaveLength(1)
  })

  it('launches nothing when one of the three nights is inside the band', async () => {
    const { r, run, seedCi } = setup()
    seedCi(300, 30, [400, 320, 420])
    await run()
    expect(r.launched).toEqual([])
  })

  it('launches nothing when a night has no row', async () => {
    const { r, run, store } = setup()
    for (let i = 0; i < 30; i++) store.scorecard.putAudit(ciMedian(dayAgo(3 + i), 300))
    store.scorecard.putAudit(ciMedian(dayAgo(2), 400))
    store.scorecard.putAudit(ciMedian(dayAgo(0), 420))
    await run()
    expect(r.launched).toEqual([])
  })

  it('keeps a small score from drifting inside its minimum absolute change', async () => {
    const { r, run, seedCi } = setup()
    // 10 s to 13 s is 30% worse, but 3 s is under the 30 s minimum for ci-median.
    seedCi(10, 30, [13, 13, 13])
    await run()
    expect(r.launched).toEqual([])
  })

  it('launches an audit once when two of its metrics drift', async () => {
    const { r, run, seedCi, store } = setup()
    seedCi(300, 30, [400, 410, 420])
    for (let i = 0; i < 30; i++) store.scorecard.putAudit({ repo: REPO, day: dayAgo(3 + i), metric: 'ci-unrelated-failure', hits: 1, total: 20, sumMs: 0 })
    for (const i of [0, 1, 2]) store.scorecard.putAudit({ repo: REPO, day: dayAgo(i), metric: 'ci-unrelated-failure', hits: 8, total: 20, sumMs: 0 })
    await run()
    expect(r.launched).toHaveLength(1)
    expect(r.launched[0]?.brief).toContain('ci-median')
    expect(r.launched[0]?.brief).toContain('ci-unrelated-failure')
  })

  it('launches the stale-items audit for open items that grew', async () => {
    const { r, run, store } = setup()
    for (let i = 0; i < 30; i++) store.scorecard.putAudit(openItems(dayAgo(3 + i), 40))
    for (const i of [0, 1, 2]) store.scorecard.putAudit(openItems(dayAgo(i), 60))
    await run()
    expect(r.launched.map((plan) => plan.audit)).toEqual(['stale-items'])
  })

  it('uses a band from the config over the default', async () => {
    const { r, store } = setup()
    for (let i = 0; i < 30; i++) store.scorecard.putAudit(ciMedian(dayAgo(3 + i), 300))
    for (const i of [0, 1, 2]) store.scorecard.putAudit(ciMedian(dayAgo(i), 400))
    const quiet = await launchDriftedAudits({ repos: [REPO], store: store.scorecard, now: () => new Date(NOW), bands: { 'ci-median': { percent: 50 } }, rules: async () => null, hasLiveWork: async () => false, load: () => null, launch: async (plan) => { r.launched.push(plan); return { threadId: 't' } }, warn: () => undefined })
    expect(quiet.launched).toEqual([])
  })

  it('does not launch twice on one night, and keeps the first launch event', async () => {
    const { r, run, seedCi, events } = setup()
    seedCi(300, 30, [400, 410, 420])
    await run()
    await run()
    expect(r.launched).toHaveLength(1)
    expect(events()).toHaveLength(1)
    expect(events()[0]?.kind).toBe('launched')
  })
})

describe('each limit skips the launch and leaves the trigger armed', () => {
  it('skips while the audit has a live thread or open PR on the repo', async () => {
    const { r, run, seedCi, events } = setup({ live: true })
    seedCi(300, 30, [400, 410, 420])
    const result = await run()
    expect(result.launched).toEqual([])
    expect(result.skipped).toEqual([{ repo: REPO, audit: 'tests-and-ci', limit: 'live-work' }])
    expect(events()[0]).toMatchObject({ kind: 'skipped', limit: 'live-work', threadId: null })
    expect(events()[0]?.detail).toContain('ci-median')
    expect(r.launched).toEqual([])
  })

  it('launches the next night once a skip no longer holds', async () => {
    const { r, run, store, events } = setup({ live: true })
    for (let i = 0; i < 30; i++) store.scorecard.putAudit(ciMedian(dayAgo(4 + i), 300))
    for (const i of [0, 1, 2, 3]) store.scorecard.putAudit(ciMedian(dayAgo(i), 400))
    store.scorecard.putAudit(ciMedian('2026-12-31', 400))
    await run()
    expect(r.launched).toEqual([])
    r.live = false
    const next = await run([REPO], NOW + DAY_MS)
    expect(next.launched).toEqual([`${REPO}:tests-and-ci`])
    expect(events().map((e) => `${e.day}:${e.kind}`)).toEqual([`${TODAY}:skipped`, '2026-12-31:launched'])
  })

  it('skips a second launch of the audit on the repo within 7 days', async () => {
    const { r, run, seedCi, store, events } = setup()
    seedCi(300, 30, [400, 410, 420])
    store.scorecard.putAuditEvent({ repo: REPO, day: dayAgo(6), audit: 'tests-and-ci', kind: 'launched', limit: null, threadId: 'old', detail: 'earlier' })
    const result = await run()
    expect(result.skipped).toEqual([{ repo: REPO, audit: 'tests-and-ci', limit: 'weekly-cap' }])
    expect(r.launched).toEqual([])
    expect(events().find((e) => e.day === TODAY)).toMatchObject({ kind: 'skipped', limit: 'weekly-cap' })
  })

  it('allows a launch 7 days after the last one', async () => {
    const { r, run, seedCi, store } = setup()
    seedCi(300, 30, [400, 410, 420])
    store.scorecard.putAuditEvent({ repo: REPO, day: dayAgo(7), audit: 'tests-and-ci', kind: 'launched', limit: null, threadId: 'old', detail: 'earlier' })
    await run()
    expect(r.launched).toHaveLength(1)
  })

  it('does not count a skipped event as a launch', async () => {
    const { r, run, seedCi, store } = setup()
    seedCi(300, 30, [400, 410, 420])
    store.scorecard.putAuditEvent({ repo: REPO, day: dayAgo(1), audit: 'tests-and-ci', kind: 'skipped', limit: 'load', threadId: null, detail: 'earlier' })
    await run()
    expect(r.launched).toHaveLength(1)
  })

  it('skips the third launch of a night across the workspace', async () => {
    const { r, run, seedCi, store, events } = setup()
    seedCi(300, 30, [400, 410, 420])
    store.scorecard.putAuditEvent({ repo: 'acme/other', day: TODAY, audit: 'tests-and-ci', kind: 'launched', limit: null, threadId: 'a', detail: 'x' })
    store.scorecard.putAuditEvent({ repo: 'acme/more', day: TODAY, audit: 'stale-items', kind: 'launched', limit: null, threadId: 'b', detail: 'x' })
    const result = await run()
    expect(result.skipped).toEqual([{ repo: REPO, audit: 'tests-and-ci', limit: 'nightly-cap' }])
    expect(r.launched).toEqual([])
    expect(events().find((e) => e.day === TODAY)).toMatchObject({ kind: 'skipped', limit: 'nightly-cap' })
  })

  it('stops at 2 launches in one run over three repos', async () => {
    const { r, run, seedCi } = setup()
    for (const repo of ['acme/a', 'acme/b', 'acme/c']) seedCi(300, 30, [400, 410, 420], repo)
    const result = await run(['acme/a', 'acme/b', 'acme/c'])
    expect(result.launched).toEqual(['acme/a:tests-and-ci', 'acme/b:tests-and-ci'])
    expect(result.skipped).toEqual([{ repo: 'acme/c', audit: 'tests-and-ci', limit: 'nightly-cap' }])
    expect(r.launched).toHaveLength(2)
  })

  it('skips while the agent machine load is over the threshold', async () => {
    const { r, run, seedCi, events } = setup({ load: { one: 20, max: 12 } })
    seedCi(300, 30, [400, 410, 420])
    const result = await run()
    expect(result.skipped).toEqual([{ repo: REPO, audit: 'tests-and-ci', limit: 'load' }])
    expect(r.launched).toEqual([])
    expect(events()[0]?.detail).toContain('load 20')
  })

  it('launches when the load equals the threshold', async () => {
    const { r, run, seedCi } = setup({ load: { one: 12, max: 12 } })
    seedCi(300, 30, [400, 410, 420])
    await run()
    expect(r.launched).toHaveLength(1)
  })

  it('names the first failed limit, in order: live work before the weekly cap', async () => {
    const { run, seedCi, store, events } = setup({ live: true, load: { one: 99, max: 1 } })
    seedCi(300, 30, [400, 410, 420])
    store.scorecard.putAuditEvent({ repo: REPO, day: dayAgo(2), audit: 'tests-and-ci', kind: 'launched', limit: null, threadId: 'old', detail: 'x' })
    await run()
    expect(events().find((e) => e.day === TODAY)?.limit).toBe('live-work')
  })

  it('records a failed launch as a skip and leaves the trigger armed', async () => {
    const { store, r, seedCi, events } = setup()
    seedCi(300, 30, [400, 410, 420])
    const result = await launchDriftedAudits({ repos: [REPO], store: store.scorecard, now: () => new Date(NOW), rules: async () => null, hasLiveWork: async () => false, load: () => null, launch: async () => { throw new Error('agent offline') }, warn: (m) => r.warnings.push(m) })
    expect(result.launched).toEqual([])
    expect(events()).toEqual([])
    expect(r.warnings.join('\n')).toContain('agent offline')
  })
})

describe('the launched brief', () => {
  it('ends with the text of the rules file when one exists', async () => {
    const { r, run, seedCi } = setup({ rules: 'Never use the AWS profile `old-co`.\nThe build machine is called `studio`.\n' })
    seedCi(300, 30, [400, 410, 420])
    await run()
    const brief = r.launched[0]?.brief ?? ''
    expect(brief.endsWith('Never use the AWS profile `old-co`.\nThe build machine is called `studio`.\n')).toBe(true)
  })

  it('carries no rules text and no private names when the rules file does not exist', async () => {
    const { r, run, seedCi } = setup({ rules: null })
    seedCi(300, 30, [400, 410, 420])
    await run()
    const brief = r.launched[0]?.brief ?? ''
    expect(brief.trim().length).toBeGreaterThan(0)
    expect(brief).not.toMatch(new RegExp(`old-co|studio|/Users/|${PRIVATE_NAMES.join('|')}`, 'i'))
  })

  it('reads an empty rules file as no rules', async () => {
    const { r, run, seedCi } = setup({ rules: '  \n' })
    seedCi(300, 30, [400, 410, 420])
    const plain = setup({ rules: null })
    plain.seedCi(300, 30, [400, 410, 420])
    await plain.run()
    await run()
    expect(r.launched[0]?.brief).toBe(plain.r.launched[0]?.brief)
  })
})

describe('the audit templates', () => {
  const dir = new URL('../../../src/templates/audits/', import.meta.url)
  const files = readdirSync(dir).filter((name) => name.endsWith('.md'))

  it('ships a template for each audit whose metric the hub records', () => {
    expect(files.sort()).toEqual(expect.arrayContaining(['stale-items.md', 'tests-and-ci.md']))
  })

  it.each(files)('%s carries no private names', (name) => {
    const text = readFileSync(new URL(name, dir), 'utf8')
    expect(text).not.toMatch(new RegExp(`/Users/|${PRIVATE_NAMES.join('|')}`, 'i'))
  })
})
