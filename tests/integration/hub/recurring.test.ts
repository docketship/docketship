// docketship#4090 (reqts/policy-guards.md, "Recurring stories"): a repo file's `recurring:` entry gets one `RowDeadlines` key. When the key fires, the hub files one story labelled `recurring:<id>`
// unless an open issue carries that label, and writes one `recurring` record per due instant. The test drives a manual scheduler, a fake clock, a fake issue list and filer, and the memory state store,
// so no timer runs and no `gh` is spawned.
import { describe, expect, it } from 'vitest'
import { createRecurring, createRecurringFiler, type RecurringFile } from '../../../packages/hub/src/recurring.ts'
import { createRowDeadlines } from '../../../packages/hub/src/row-deadlines.ts'
import type { AutomationRecord } from '../../../src/core/model.ts'
import { createEffectClaims } from '../../../src/state/effect-claims.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { RECURRING_STORIES_EPIC } from '../../../src/github-writes/story-epics.ts'
import { FakeFilingGh } from '../../helpers/fake-filing-gh.ts'
import { MIN } from '../../helpers/runtime-fixtures.ts'

const REPO = 'acme/app'
const SUBJECT = `recurring:${REPO}:dep-audit`
const MONDAY_9 = Date.parse('2026-11-23T09:00:00.000Z')
const ENTRY = { id: 'dep-audit', cron: '0 9 * * 1', title: 'Weekly dependency audit', labels: ['maintenance'], body: 'Audit direct dependencies.\n\n## Done when\n\n- cmd: `pnpm audit` prints 0 vulnerabilities\n' }

interface Timer { fire: () => void; ms: number; cancelled: boolean }

/** The state two hubs share: the claim store, the automation records, and the issues GitHub holds. */
function world(start: number) {
  const clock = { at: start }
  const store = createMemoryStateStore(() => clock.at)
  const automation: AutomationRecord[] = []
  const issues: Array<{ number: number; repo: string; labels: string[]; open: boolean }> = []
  const filed: RecurringFile[] = []
  const failures = { next: 0 }
  function hub(name: string, over: { filing?: boolean } = {}) {
    const order: Timer[] = []
    const deadlines = createRowDeadlines({
      now: () => clock.at,
      schedule: (fire, ms) => {
        const timer: Timer = { fire: () => { timer.cancelled = true; fire() }, ms, cancelled: false }
        order.push(timer)
        return () => { timer.cancelled = true }
      },
    })
    const warns: string[] = []
    const recurring = createRecurring({
      deadlines,
      claims: createEffectClaims({ store, holder: name, warn: (m) => void warns.push(m), now: () => new Date(clock.at) }),
      recordsOf: (subject) => automation.filter((r) => r.threadId === subject),
      record: async (rec) => void automation.push(rec),
      openIssues: async (repo, label) => issues.filter((i) => i.repo === repo && i.open && i.labels.includes(label)).map((i) => i.number),
      file: async (repo, input) => {
        if (failures.next > 0) {
          failures.next -= 1
          throw new Error('gh: HTTP 502')
        }
        filed.push(input)
        const number = 100 + filed.length
        issues.push({ number, repo, labels: input.labels, open: true })
        return number
      },
      now: () => clock.at,
      newId: () => `${name}-${automation.length}`,
      warn: (m) => void warns.push(m),
    })
    return {
      recurring,
      warns,
      deadlines,
      live: (): Timer[] => order.filter((t) => !t.cancelled),
      /** Moves the clock to `to` and fires the live timers that are due, oldest first. */
      async advance(to: number): Promise<void> {
        clock.at = to
        for (const timer of order.filter((t) => !t.cancelled)) timer.fire()
        await recurring.settled()
      },
    }
  }
  return { clock, automation, issues, filed, failures, hub }
}

const recordsOf = (w: ReturnType<typeof world>) => w.automation.filter((r) => r.rule === 'recurring' && r.threadId === SUBJECT).map((r) => ({ key: r.key, ...(JSON.parse(r.value ?? '{}') as object) }))

describe('recurring entry', () => {
  it('arms one deadline per entry, and firing it files one issue with the labels and writes a record', async () => {
    const w = world(MONDAY_9 - 60 * MIN)
    const hub = w.hub('hub-a')
    hub.recurring.sync(REPO, [ENTRY])
    expect(hub.live()).toHaveLength(1)
    expect(hub.deadlines.has(SUBJECT)).toBe(true)
    // the first timer fires when the next Monday 09:00 UTC arrives
    expect(hub.live()[0]?.ms).toBe(60 * MIN)
    await hub.advance(MONDAY_9)
    expect(w.filed).toEqual([{ title: 'Weekly dependency audit', body: ENTRY.body, labels: ['recurring:dep-audit', 'maintenance'] }])
    expect(recordsOf(w)).toEqual([{ key: '2026-11-23T09:00:00.000Z', kind: 'filed', issue: 101 }])
    // the next instant is armed: Monday a week on
    expect(hub.deadlines.has(SUBJECT)).toBe(true)
    expect(hub.live().at(-1)?.ms).toBe(7 * 24 * 60 * MIN)
  })

  it('a second hub over the same store files none', async () => {
    const w = world(MONDAY_9 - 60 * MIN)
    const a = w.hub('hub-a')
    const b = w.hub('hub-b')
    a.recurring.sync(REPO, [ENTRY])
    b.recurring.sync(REPO, [ENTRY])
    // both fire at the instant; the claim lets one of them file
    w.clock.at = MONDAY_9
    for (const timer of [...a.live(), ...b.live()]) timer.fire()
    await Promise.all([a.recurring.settled(), b.recurring.settled()])
    expect(w.filed).toHaveLength(1)
    expect(recordsOf(w)).toHaveLength(1)
  })

  it('records skipped-open-duplicate and files nothing while an open issue carries the label', async () => {
    const w = world(MONDAY_9 - 60 * MIN)
    w.issues.push({ number: 77, repo: REPO, labels: ['recurring:dep-audit'], open: true })
    const hub = w.hub('hub-a')
    hub.recurring.sync(REPO, [ENTRY])
    await hub.advance(MONDAY_9)
    expect(w.filed).toEqual([])
    expect(recordsOf(w)).toEqual([{ key: '2026-11-23T09:00:00.000Z', kind: 'skipped-open-duplicate', open: 77 }])
    // the next instant is armed all the same
    expect(hub.deadlines.has(SUBJECT)).toBe(true)
  })

  it('a closed issue with the label does not block the next filing', async () => {
    const w = world(MONDAY_9 - 60 * MIN)
    w.issues.push({ number: 77, repo: REPO, labels: ['recurring:dep-audit'], open: false })
    const hub = w.hub('hub-a')
    hub.recurring.sync(REPO, [ENTRY])
    await hub.advance(MONDAY_9)
    expect(w.filed).toHaveLength(1)
  })

  it('a hub down across three instants files one story on start', async () => {
    const w2 = world(MONDAY_9)
    w2.automation.push({ threadId: SUBJECT, rule: 'recurring', key: '2026-11-23T09:00:00.000Z', value: JSON.stringify({ kind: 'filed', issue: 90 }), at: '2026-11-23T09:00:01.000Z' })
    w2.clock.at = Date.parse('2026-12-14T09:30:00.000Z') // Mondays 11-30, 12-07 and 12-14 passed while the hub was down
    const restarted = w2.hub('hub-a')
    restarted.recurring.sync(REPO, [ENTRY])
    await restarted.advance(w2.clock.at)
    expect(w2.filed).toHaveLength(1)
    expect(recordsOf(w2).map((r) => r.key)).toEqual(['2026-11-23T09:00:00.000Z', '2026-12-14T09:00:00.000Z'])
  })

  it('an instant that already has a record is not filed again after a restart', async () => {
    const w = world(MONDAY_9 + 5 * MIN)
    w.automation.push({ threadId: SUBJECT, rule: 'recurring', key: '2026-11-23T09:00:00.000Z', value: JSON.stringify({ kind: 'filed', issue: 90 }), at: '2026-11-23T09:00:01.000Z' })
    const hub = w.hub('hub-a')
    hub.recurring.sync(REPO, [ENTRY])
    await hub.advance(MONDAY_9 + 5 * MIN)
    expect(w.filed).toEqual([])
    expect(hub.deadlines.has(SUBJECT)).toBe(true)
  })

  it('a new entry does not file the instants that passed before it appeared', async () => {
    const w = world(MONDAY_9 + 5 * MIN)
    const hub = w.hub('hub-a')
    hub.recurring.sync(REPO, [ENTRY])
    await hub.advance(MONDAY_9 + 5 * MIN)
    expect(w.filed).toEqual([])
    expect(hub.live().at(-1)?.ms).toBe(7 * 24 * 60 * MIN - 5 * MIN)
  })

  it('removing the entry cancels its deadline, and a file with no entry arms none', async () => {
    const w = world(MONDAY_9 - 60 * MIN)
    const hub = w.hub('hub-a')
    hub.recurring.sync(REPO, [ENTRY, { ...ENTRY, id: 'other' }])
    expect(hub.live()).toHaveLength(2)
    hub.recurring.sync(REPO, [{ ...ENTRY, id: 'other' }])
    expect(hub.deadlines.has(SUBJECT)).toBe(false)
    expect(hub.deadlines.has(`recurring:${REPO}:other`)).toBe(true)
    hub.recurring.sync(REPO, [])
    expect(hub.live()).toEqual([])
    await hub.advance(MONDAY_9)
    expect(w.filed).toEqual([])
  })

  it('a changed cron re-arms the same key at the new instant', () => {
    const w = world(MONDAY_9 - 60 * MIN)
    const hub = w.hub('hub-a')
    hub.recurring.sync(REPO, [ENTRY])
    hub.recurring.sync(REPO, [{ ...ENTRY, cron: '30 9 * * 1' }])
    expect(hub.live()).toHaveLength(1)
    expect(hub.live()[0]?.ms).toBe(90 * MIN)
  })

  it('retries a failed create five minutes on, at most three times, then records skipped with the error', async () => {
    const w = world(MONDAY_9 - 60 * MIN)
    w.failures.next = 99
    const hub = w.hub('hub-a')
    hub.recurring.sync(REPO, [ENTRY])
    await hub.advance(MONDAY_9)
    expect(recordsOf(w)).toEqual([])
    expect(hub.live().at(-1)?.ms).toBe(5 * MIN)
    await hub.advance(MONDAY_9 + 5 * MIN)
    await hub.advance(MONDAY_9 + 10 * MIN)
    expect(recordsOf(w)).toEqual([])
    await hub.advance(MONDAY_9 + 15 * MIN)
    expect(recordsOf(w)).toEqual([{ key: '2026-11-23T09:00:00.000Z', kind: 'skipped', error: 'gh: HTTP 502' }])
    expect(w.filed).toEqual([])
    // the next weekly instant is armed
    expect(hub.deadlines.has(SUBJECT)).toBe(true)
  })

  it('a create that fails once and then works files one issue', async () => {
    const w = world(MONDAY_9 - 60 * MIN)
    w.failures.next = 1
    const hub = w.hub('hub-a')
    hub.recurring.sync(REPO, [ENTRY])
    await hub.advance(MONDAY_9)
    await hub.advance(MONDAY_9 + 5 * MIN)
    expect(w.filed).toHaveLength(1)
    expect(recordsOf(w)).toEqual([{ key: '2026-11-23T09:00:00.000Z', kind: 'filed', issue: 101 }])
  })
})

describe('createRecurringFiler', () => {
  const body = 'Audit direct dependencies.\n\n## Done when\n\n- cmd: `pnpm audit` exits 0\n'
  const filer = (filing: FakeFilingGh) => createRecurringFiler(filing.port, () => new Date(MONDAY_9))

  it('creates the recurring label with --force, then files the story under the recurring epic with every label, and returns the issue number', async () => {
    const filing = new FakeFilingGh(REPO)
    const epic = filing.seedEpic(RECURRING_STORIES_EPIC.title, 4087)
    const number = await filer(filing)(REPO, { title: 'Weekly dependency audit', body, labels: ['recurring:dep-audit', 'maintenance'] })
    const [story] = filing.issues
    expect(number).toBe(story?.number)
    expect(story?.labels).toEqual(['recurring:dep-audit', 'maintenance'])
    expect(story?.parent).toBe(epic.number)
    expect(story?.body).toContain('## Related')
    expect(filing.calls[0]?.slice(0, 5)).toEqual(['label', 'create', 'recurring:dep-audit', '--repo', REPO])
    expect(filing.calls[0]).toContain('--force')
  })

  it('creates the recurring epic when none is open', async () => {
    const filing = new FakeFilingGh(REPO)
    await filer(filing)(REPO, { title: 'Weekly dependency audit', body, labels: ['recurring:dep-audit'] })
    expect(filing.epics.map((e) => e.title)).toEqual([RECURRING_STORIES_EPIC.title])
    expect(filing.issues[0]?.parent).toBe(filing.epics[0]?.number)
  })

  it('returns the issue number when its epic link failed, so a retry does not file a second story', async () => {
    const filing = new FakeFilingGh(REPO)
    filing.seedEpic(RECURRING_STORIES_EPIC.title, 4087)
    filing.failLink = true
    const number = await filer(filing)(REPO, { title: 'Weekly dependency audit', body, labels: ['recurring:dep-audit'] })
    expect(filing.creates().filter((c) => !c.includes('epic'))).toHaveLength(1)
    expect(number).toBe(filing.issues[0]?.number)
  })

  it('files under a new epic with the same title when the recurring epic holds 100 sub-issues (#4597)', async () => {
    const filing = new FakeFilingGh(REPO)
    const full = filing.seedEpic(RECURRING_STORIES_EPIC.title, 4087)
    filing.holdSubIssues(full.number, 100)
    const number = await filer(filing)(REPO, { title: 't', body, labels: ['recurring:x'] })
    const added = filing.epics.filter((e) => e.number !== full.number)
    expect(added).toMatchObject([{ title: RECURRING_STORIES_EPIC.title }])
    expect(filing.issues.find((i) => i.number === number)?.parent).toBe(added[0]?.number)
  })
})
