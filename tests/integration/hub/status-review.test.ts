// docketship#303: the hub arms one `RowDeadlines` key for the daily status review while the owner's setting is on. When it fires, the hub claims `effect:status-review:report:<dueAt>` in the shared store,
// so two hubs write one report per due day. The test drives a manual scheduler, a fake clock and the memory state store, so no timer runs.
import { describe, expect, it } from 'vitest'
import { createHubHeal } from '../../../packages/hub/src/heal.ts'
import { createStatusReview } from '../../../packages/hub/src/status-review.ts'
import { createRowDeadlines } from '../../../packages/hub/src/row-deadlines.ts'
import type { AutomationRecord, IssueFacts, LaunchRecord, SubjectKey, ThreadFacts } from '../../../src/core/model.ts'
import type { StatusReviewInput, StatusReviewSetting } from '../../../src/core/status-review.ts'
import { createEffectClaims } from '../../../src/state/effect-claims.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { threadIdFor } from '../../../src/core/work.ts'
import { closedIssue, issue, iso, pr, run, thread, MIN, STORY } from '../../helpers/runtime-fixtures.ts'

const NINE = Date.parse('2026-12-21T09:00:00.000Z')
const DAY = 24 * 60 * MIN

interface Timer { fire: () => void; ms: number; cancelled: boolean }

const NO_REPAIRS: StatusReviewSetting['repairs'] = { settleFinished: false, settleReplaced: false, restartReview: false }
type Setting = Omit<StatusReviewSetting, 'repairs'> & { repairs?: Partial<StatusReviewSetting['repairs']> }
const full = (setting: Setting): StatusReviewSetting => ({ ...setting, repairs: { ...NO_REPAIRS, ...setting.repairs } })

function world(start: number, setting: Setting) {
  const clock = { at: start }
  // What the repairs sent, in order, and what a fresh read of the thread, the row and the PR answers.
  const sent = { calls: [] as string[], still: true, holds: true, failSettle: new Set<string>() }
  const store = createMemoryStateStore(() => clock.at)
  const automation: AutomationRecord[] = []
  const held = { setting: full(setting) }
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
    let healIds = 0
    const heal = createHubHeal({ automation: { record: async (_id, rec) => void automation.push(rec), mark: async () => undefined }, records: () => automation, now: () => new Date(clock.at), newId: () => `${name}-heal-${(healIds += 1)}` })
    const review = createStatusReview({
      deadlines,
      repairs: {
        heal,
        holds: async () => sent.holds,
        recheck: async (stall) => { sent.calls.push(`recheck ${stall.threadId ?? stall.subject}`); return sent.still },
        settle: async (threadId, rule) => {
          if (sent.failSettle.has(threadId)) throw new Error('the agent refused the settle')
          sent.calls.push(`settle ${threadId} ${rule}`)
        },
        review: async (key) => void sent.calls.push(`review ${key}`),
      },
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
  return { clock, automation, held, collected, hub, input, sent }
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
    w.held.setting = full({ enabled: true, time: '10:30' })
    await hub.review.sync()
    expect(hub.live()).toHaveLength(1)
    expect(hub.live()[0]?.ms).toBe(150 * MIN)
    w.held.setting = full({ enabled: false, time: '10:30' })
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

/** docketship#317: a thread no owner touched, launched on a story that has since closed. */
function closedStories(count: number) {
  const issues: IssueFacts[] = []
  const threads: ThreadFacts[] = []
  const launches: LaunchRecord[] = []
  for (let i = 0; i < count; i += 1) {
    const key = `story:acme/app#${100 + i}` as SubjectKey
    issues.push(issue({ key, number: 100 + i, url: `https://github.com/acme/app/issues/${100 + i}`, state: 'closed', stateReason: 'completed', closedAt: iso(-10 * MIN) }))
    const t = thread({ threadId: threadIdFor(key, `${String(i).padStart(8, '0')}-bbbb-4bbb-8bbb-bbbbbbbbbbbb`), ownerTyped: false, serverUserMessages: [], openedAt: null, lastVisitedAt: iso(-2 * DAY) })
    threads.push(t)
    launches.push({ threadId: t.threadId, subjectKey: key, kind: 'start', commandId: `c${i}`, attempts: 1, branch: null, createdAt: t.createdAt, attemptedAt: t.createdAt, sentAt: t.createdAt, step: 'thread', errorCode: null, errorText: null, dismissedAt: null, autostart: true })
  }
  return { issues, threads, launches }
}

interface Repair { repair: string; subject: string; threadId?: string; result: string; detail: string }
const repairsOf = (w: ReturnType<typeof world>): Repair[] => (JSON.parse(reports(w)[0]?.value ?? '{}') as { repairs?: Repair[] }).repairs ?? []
const heals = (w: ReturnType<typeof world>) => w.automation.filter((r) => r.rule.startsWith('heal:'))

describe('daily status review repairs (docketship#317)', () => {
  function stage(count: number, repairs: Setting['repairs']) {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00', repairs })
    const closed = closedStories(count)
    w.input.issues = closed.issues
    w.input.prs = []
    w.input.threads = closed.threads
    w.input.launches = closed.launches
    return { w, ...closed }
  }

  it('lists a finished thread and sends nothing while its kind is off', async () => {
    const { w, threads } = stage(1, {})
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    const value = JSON.parse(reports(w)[0]?.value ?? '{}') as { stalls: Array<{ kind: string; threadId?: string }> }
    expect(value.stalls).toEqual([expect.objectContaining({ kind: 'thread-outlives-subject', threadId: threads[0]?.threadId })])
    expect(w.sent.calls).toEqual([])
    expect(repairsOf(w)).toEqual([])
    expect(heals(w)).toEqual([])
  })

  it('settles a finished thread through the heal path with its kind on, and the report names the action and its result', async () => {
    const { w, threads } = stage(1, { settleFinished: true })
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    const id = threads[0]?.threadId ?? ''
    expect(w.sent.calls).toEqual([`recheck ${id}`, `settle ${id} settle-closed`])
    expect(repairsOf(w)).toEqual([expect.objectContaining({ repair: 'settleFinished', subject: 'story:acme/app#100', threadId: id, result: 'repaired' })])
    // The repair wrote the hub's heal record before it settled: rule `heal:<invariant>`, the story as subject, the thread as cause.
    expect(heals(w)).toEqual([expect.objectContaining({ rule: 'heal:status-review-settle-finished', threadId: 'story:acme/app#100', key: id })])
  })

  it('leaves the other kinds off when one is on', async () => {
    const { w } = stage(1, { settleReplaced: true, restartReview: true })
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    expect(w.sent.calls).toEqual([])
  })

  it('reads the case again right before the repair and skips it when it changed since the report', async () => {
    const { w, threads } = stage(1, { settleFinished: true })
    w.sent.still = false
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    expect(w.sent.calls).toEqual([`recheck ${threads[0]?.threadId}`])
    expect(repairsOf(w)).toEqual([expect.objectContaining({ repair: 'settleFinished', result: 'skipped', detail: expect.stringContaining('changed since the report') })])
    expect(heals(w)).toEqual([])
  })

  it('sends nothing and reports each case skipped while this hub does not hold the class that sends it', async () => {
    const { w } = stage(2, { settleFinished: true })
    w.sent.holds = false
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    expect(w.sent.calls).toEqual([])
    expect(repairsOf(w).map((r) => r.result)).toEqual(['skipped', 'skipped'])
  })

  it('settles at most 25 threads in one run and lists the rest as left for the next run', async () => {
    const { w, threads } = stage(30, { settleFinished: true })
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    expect(w.sent.calls.filter((c) => c.startsWith('settle '))).toHaveLength(25)
    const repairs = repairsOf(w)
    expect(repairs.filter((r) => r.result === 'repaired')).toHaveLength(25)
    const left = repairs.filter((r) => r.result === 'left')
    expect(left.map((r) => r.threadId)).toEqual(threads.slice(25).map((t) => t.threadId))
    expect(left.every((r) => r.detail.includes('next run'))).toBe(true)
    expect(w.sent.calls.some((c) => c.includes(threads[29]?.threadId ?? 'none'))).toBe(false)
  })

  it('records a settle the agent refused as failed and goes on to the next case', async () => {
    const { w, threads } = stage(2, { settleFinished: true })
    w.sent.failSettle.add(threads[0]?.threadId ?? '')
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    expect(repairsOf(w).map((r) => r.result)).toEqual(['failed', 'repaired'])
    expect(repairsOf(w)[0]?.detail).toContain('the agent refused the settle')
  })

  it('starts a review on the current head of a PR whose newest review names an older head, once that kind is on', async () => {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00', repairs: { restartReview: true } })
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    const prKey = w.input.prs[0]?.key ?? ''
    expect(w.sent.calls).toEqual([`recheck ${prKey}`, `review ${prKey}`])
    expect(repairsOf(w)).toEqual([expect.objectContaining({ repair: 'restartReview', subject: prKey, result: 'repaired' })])
    expect(heals(w)).toEqual([expect.objectContaining({ rule: 'heal:status-review-restart-review', threadId: prKey, key: 'b'.repeat(40) })])
  })
})

/** docketship#337: one nightly run with all three repair switches on, over one hub state that holds a stall of each repairable kind. */
describe('daily status review with all three repair kinds on (docketship#337)', () => {
  const REPLACED = 'story:acme/app#50' as SubjectKey

  function stageAll() {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00', repairs: { settleFinished: true, settleReplaced: true, restartReview: true } })
    // (a) a closed story with an unsettled thread
    const closed = closedStories(1)
    // (b) an open story whose row carries a newer thread than an unsettled older one
    const quiet = (tag: string, over: Partial<ThreadFacts>) => thread({ threadId: threadIdFor(REPLACED, `${tag}-bbbb-4bbb-8bbb-bbbbbbbbbbbb`), ownerTyped: false, serverUserMessages: [], openedAt: null, lastVisitedAt: iso(-2 * DAY), ...over })
    const older = quiet('00000050', { createdAt: iso(-3 * DAY) })
    const newer = quiet('00000051', { createdAt: iso(-60 * MIN), runs: [run('running')] })
    const launchOf = (t: ThreadFacts): LaunchRecord => ({ threadId: t.threadId, subjectKey: REPLACED, kind: 'start', commandId: `c-${t.threadId}`, attempts: 1, branch: null, createdAt: t.createdAt, attemptedAt: t.createdAt, sentAt: t.createdAt, step: 'thread', errorCode: null, errorText: null, dismissedAt: null, autostart: true })
    const row: StatusReviewInput['rows'][number] = {
      key: REPLACED, kind: 'story', presentation: { section: 'running' },
      state: { kind: 'busy', work: { kind: 'working', thread: { threadId: newer.threadId }, lastActivityAt: iso(-MIN) }, facts: { kind: 'ready' } },
    }
    // (c) the PR the world already holds: its newest review names an older head.
    w.input.issues = [...closed.issues, issue({ key: REPLACED, number: 50, url: 'https://github.com/acme/app/issues/50' })]
    w.input.threads = [...closed.threads, older, newer]
    w.input.launches = [...closed.launches, launchOf(older), launchOf(newer)]
    w.input.rows = [row]
    return { w, closedThread: closed.threads[0]?.threadId ?? '', older: older.threadId, newer: newer.threadId }
  }

  it('settles the closed story thread and the replaced thread and starts a review on the PR head in one run, and the report names each', async () => {
    const { w, closedThread, older, newer } = stageAll()
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    const prKey = w.input.prs[0]?.key ?? ''
    // Each repair rechecks its case, then sends: two settles with their rules and one review. The newer thread is never touched.
    expect(w.sent.calls).toEqual(expect.arrayContaining([`settle ${closedThread} settle-closed`, `settle ${older} settle-superseded`, `review ${prKey}`]))
    expect(w.sent.calls.filter((c) => c.startsWith('settle '))).toHaveLength(2)
    expect(w.sent.calls.filter((c) => c.startsWith('review '))).toHaveLength(1)
    expect(w.sent.calls.some((c) => c.includes(newer))).toBe(false)
    expect(reports(w)).toHaveLength(1)
    const repairs = repairsOf(w)
    expect(repairs).toHaveLength(3)
    expect(repairs).toEqual(expect.arrayContaining([
      expect.objectContaining({ repair: 'settleFinished', subject: 'story:acme/app#100', threadId: closedThread, result: 'repaired' }),
      expect.objectContaining({ repair: 'settleReplaced', subject: REPLACED, threadId: older, result: 'repaired' }),
      expect.objectContaining({ repair: 'restartReview', subject: prKey, result: 'repaired' }),
    ]))
    expect(heals(w)).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'heal:status-review-settle-replaced', threadId: REPLACED, key: older }),
      expect.objectContaining({ rule: 'heal:status-review-settle-finished', threadId: 'story:acme/app#100', key: closedThread }),
      expect.objectContaining({ rule: 'heal:status-review-restart-review', threadId: prKey, key: 'b'.repeat(40) }),
    ]))
  })
})

