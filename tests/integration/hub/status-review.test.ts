// docketship#303: the hub arms one `RowDeadlines` key for the daily status review while the owner's setting is on. When it fires, the hub claims `effect:status-review:report:<dueAt>` in the shared store,
// so two hubs write one report per due day. The test drives a manual scheduler, a fake clock and the memory state store, so no timer runs.
import { describe, expect, it } from 'vitest'
import { createStatusReview } from '../../../packages/hub/src/status-review.ts'
import { createRowDeadlines } from '../../../packages/hub/src/row-deadlines.ts'
import type { AutomationRecord } from '../../../src/core/model.ts'
import type { StatusReviewInput, StatusReviewSetting } from '../../../src/core/status-review.ts'
import { createEffectClaims } from '../../../src/state/effect-claims.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { threadIdFor } from '../../../src/core/work.ts'
import { closedIssue, issue, iso, pr, thread, MIN, STORY } from '../../helpers/runtime-fixtures.ts'

const NINE = Date.parse('2026-12-21T09:00:00.000Z')
const DAY = 24 * 60 * MIN

interface Timer { fire: () => void; ms: number; cancelled: boolean }

function world(start: number, setting: StatusReviewSetting) {
  const clock = { at: start }
  const store = createMemoryStateStore(() => clock.at)
  const automation: AutomationRecord[] = []
  const held = { setting }
  const collected = { calls: 0, failing: false }
  // A PR whose review names an old head: one stall, so a report has something to list.
  const input: { -readonly [K in keyof StatusReviewInput]: StatusReviewInput[K] } = {
    now: new Date(start),
    issues: [issue()],
    prs: [pr({ headSha: 'b'.repeat(40), reviewedSha: 'a'.repeat(40), failingChecks: [{ name: 'moscow-review', signature: 'FAILURE' }] })],
    rows: [],
  }
  function hub(name: string) {
    const order: Timer[] = []
    const deadlines = createRowDeadlines({
      now: () => clock.at,
      schedule: (fire, ms) => {
        const timer: Timer = { fire: () => { timer.cancelled = true; fire() }, ms, cancelled: false }
        order.push(timer)
        return () => { timer.cancelled = true }
      },
    })
    const review = createStatusReview({
      deadlines,
      claims: createEffectClaims({ store, holder: name, warn: () => undefined, now: () => new Date(clock.at) }),
      setting: async () => held.setting,
      recordsOf: (subject) => automation.filter((r) => r.threadId === subject),
      record: async (rec) => void automation.push(rec),
      collect: async () => { collected.calls += 1; if (collected.failing) throw new Error('gh: HTTP 502'); return { ...input, now: new Date(clock.at) } },
      now: () => clock.at,
      newId: () => `${name}-${automation.length}`,
    })
    return {
      review,
      deadlines,
      live: (): Timer[] => order.filter((t) => !t.cancelled),
      async advance(to: number): Promise<void> {
        clock.at = to
        for (const timer of order.filter((t) => !t.cancelled)) timer.fire()
        await review.settled()
      },
    }
  }
  return { clock, automation, held, collected, hub, input }
}

/** docketship#316: a thread the hub launched on a story that has since closed. */
const closedStoryThread = () => thread({ threadId: threadIdFor(STORY, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'), ownerTyped: false, serverUserMessages: [], openedAt: null, lastVisitedAt: iso(-2 * DAY) })

const reports = (w: ReturnType<typeof world>) => w.automation.filter((r) => r.rule === 'status-review')

describe('daily status review', () => {
  it('arms no deadline and writes no report while the setting is off', async () => {
    const w = world(NINE - 60 * MIN, { enabled: false, time: '09:00' })
    const hub = w.hub('hub-a')
    await hub.review.sync()
    expect(hub.live()).toHaveLength(0)
    expect(hub.deadlines.has('status-review')).toBe(false)
    await hub.advance(NINE + DAY)
    expect(reports(w)).toEqual([])
    expect(w.collected.calls).toBe(0)
  })

  it('arms one deadline at the next due time when the setting is on, and the deadline writes one report listing the stalls', async () => {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00' })
    const hub = w.hub('hub-a')
    await hub.review.sync()
    expect(hub.live()).toHaveLength(1)
    expect(hub.live()[0]?.ms).toBe(60 * MIN)
    await hub.advance(NINE)
    expect(reports(w)).toHaveLength(1)
    const [record] = reports(w)
    expect(record?.threadId).toBe('status-review')
    expect(record?.key).toBe('2026-12-21T09:00:00.000Z')
    const value = JSON.parse(record?.value ?? '{}') as { kind: string; stalls: Array<{ kind: string; subject: string }> }
    expect(value.kind).toBe('report')
    expect(value.stalls.map((s) => s.kind)).toEqual(['stale-review'])
    // the next day is armed
    expect(hub.live()).toHaveLength(1)
    expect(hub.live()[0]?.ms).toBe(DAY)
  })

  it('writes the thread entries of a report with the thread id and the repair it would make, and writes only its own record', async () => {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00' })
    const t = closedStoryThread()
    w.input.issues = [closedIssue()]
    w.input.prs = []
    w.input.threads = [t]
    w.input.launches = [{ threadId: t.threadId, subjectKey: STORY, kind: 'start', commandId: 'c1', attempts: 1, branch: null, createdAt: t.createdAt, attemptedAt: t.createdAt, sentAt: t.createdAt, step: 'thread', errorCode: null, errorText: null, dismissedAt: null, autostart: true }]
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    const [record] = reports(w)
    const value = JSON.parse(record?.value ?? '{}') as { kind: string; stalls: Array<{ kind: string; subject: string; threadId?: string; repair?: string }> }
    expect(value.stalls).toEqual([expect.objectContaining({ kind: 'thread-outlives-subject', subject: STORY, threadId: t.threadId, repair: 'settle' })])
    // The review's only write is its own `status-review` record; nothing else reaches the automation log, the launch ledger or GitHub.
    expect(w.automation.map((r) => r.rule)).toEqual(['status-review'])
  })

  it('cancels the deadline when the owner turns the setting off, and re-arms when the time changes', async () => {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00' })
    const hub = w.hub('hub-a')
    await hub.review.sync()
    w.held.setting = { enabled: true, time: '10:30' }
    await hub.review.sync()
    expect(hub.live()).toHaveLength(1)
    expect(hub.live()[0]?.ms).toBe(150 * MIN)
    w.held.setting = { enabled: false, time: '10:30' }
    await hub.review.sync()
    expect(hub.live()).toHaveLength(0)
    await hub.advance(NINE + DAY)
    expect(reports(w)).toEqual([])
  })

  it('posts once per due day with two hubs running', async () => {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00' })
    const a = w.hub('hub-a')
    const b = w.hub('hub-b')
    await a.review.sync()
    await b.review.sync()
    w.clock.at = NINE
    for (const timer of [...a.live(), ...b.live()]) timer.fire()
    await Promise.all([a.review.settled(), b.review.settled()])
    expect(reports(w)).toHaveLength(1)
    // the day after, each hub fires again and the day still holds one report
    await Promise.all([a.advance(NINE + DAY), b.advance(NINE + DAY)])
    expect(reports(w).map((r) => r.key)).toEqual(['2026-12-21T09:00:00.000Z', '2026-12-22T09:00:00.000Z'])
  })

  it('files nothing for a due instant that already has a record', async () => {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00' })
    const hub = w.hub('hub-a')
    await hub.review.sync()
    w.automation.push({ threadId: 'status-review', rule: 'status-review', key: '2026-12-21T09:00:00.000Z', value: '{"kind":"report","stalls":[]}', at: new Date(NINE).toISOString() })
    await hub.advance(NINE)
    expect(reports(w)).toHaveLength(1)
  })

  it('retries a failed collect 5 minutes on, then records a skip with the error after three retries', async () => {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00' })
    const hub = w.hub('hub-a')
    await hub.review.sync()
    w.collected.failing = true
    await hub.advance(NINE)
    expect(reports(w)).toEqual([])
    expect(hub.live()[0]?.ms).toBe(5 * MIN)
    await hub.advance(NINE + 5 * MIN)
    await hub.advance(NINE + 10 * MIN)
    await hub.advance(NINE + 15 * MIN)
    expect(w.collected.calls).toBe(4)
    const [record] = reports(w)
    expect(JSON.parse(record?.value ?? '{}')).toEqual({ kind: 'skipped', error: 'gh: HTTP 502' })
    expect(hub.live()[0]?.ms).toBe(DAY - 15 * MIN)
  })
})
