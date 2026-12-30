// docketship#303: the hub arms one `RowDeadlines` key for the daily status review while the owner's setting is on. When it fires, the hub claims `effect:status-review:report:<dueAt>` in the shared store,
// so two hubs write one report per due day. The test drives a manual scheduler, a fake clock and the memory state store, so no timer runs.
import { Conflict } from '@feathersjs/errors'
import { describe, expect, it } from 'vitest'
import { createHubHeal } from '../../../packages/hub/src/heal.ts'
import { createStatusReview } from '../../../packages/hub/src/status-review.ts'
import { createRowDeadlines } from '../../../packages/hub/src/row-deadlines.ts'
import type { AutomationRecord, IssueFacts, LaunchRecord, SubjectKey, ThreadFacts } from '../../../src/core/model.ts'
import type { EvalNightReport } from '../../../src/core/eval-scores.ts'
import type { StatusReviewInput, StatusReviewSetting } from '../../../src/core/status-review.ts'
import { reviewSummary } from '../../../src/core/status-review-summary.ts'
import { createEffectClaims } from '../../../src/state/effect-claims.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { threadIdFor } from '../../../src/core/work.ts'
import { closedIssue, issue, iso, pr, run, thread, MIN, STORY } from '../../helpers/runtime-fixtures.ts'

const NINE = Date.parse('2026-12-21T09:00:00.000Z')
const DAY = 24 * 60 * MIN

interface Timer { fire: () => void; ms: number; cancelled: boolean }

/** A `gh` that holds the self-heal epic, lists the stories filed so far and records the title of each one it creates. */
const fakeStoryGh = (filed: string[]) => ({
  run: async (args: readonly string[]) => {
    const out = (stdout: string) => ({ stdout, stderr: '' })
    const line = args.join(' ')
    if (line.startsWith('issue create')) {
      const title = args[args.indexOf('--title') + 1] ?? ''
      if (title.startsWith('EPIC')) return out('https://github.com/docketship/docketship/issues/900\n')
      filed.push(title)
      return out(`https://github.com/docketship/docketship/issues/${900 + filed.length}\n`)
    }
    if (line.startsWith('issue list')) return out(line.includes('self-heal') && !line.includes('EPIC') ? JSON.stringify(filed.map((title, i) => ({ number: 901 + i, title, url: `https://github.com/docketship/docketship/issues/${901 + i}` }))) : '[]')
    if (line.includes('sub_issues')) return out('[]')
    return out('{"id":1,"number":900,"body":"","title":"","labels":[],"state":"open"}')
  },
})

function world(start: number, setting: StatusReviewSetting) {
  const clock = { at: start }
  // What the repairs sent, in order, and what a fresh read of the thread, the row and the PR answers.
  const sent = { calls: [] as string[], still: true, holds: true, failSettle: new Set<string>(), failRetry: new Map<string, Error>(), filed: [] as string[] }
  const store = createMemoryStateStore(() => clock.at)
  const automation: AutomationRecord[] = []
  const held: { setting: StatusReviewSetting; evals?: { night(dueAt: string): Promise<EvalNightReport> } } = { setting: setting }
  const collected = { calls: 0, failing: false }
  // docketship#407: the due instants the nightly score measurement ran for, and whether it throws.
  const measured = { at: [] as string[], failing: false, evals: [] as Array<EvalNightReport | undefined> }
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
    const heal = createHubHeal({ automation: { record: async (_id, rec) => void automation.push(rec), mark: async () => undefined }, records: () => automation, now: () => new Date(clock.at), newId: () => `${name}-heal-${(healIds += 1)}`, gh: fakeStoryGh(sent.filed) })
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
        retry: async (key) => {
          sent.calls.push(`retry ${key}`)
          const error = sent.failRetry.get(key)
          if (error !== undefined) throw error
        },
      },
      ...(held.evals === undefined ? {} : { evals: held.evals }),
      claims: createEffectClaims({ store, holder: name, warn: () => undefined, now: () => new Date(clock.at) }),
      setting: async () => held.setting,
      recordsOf: (subject) => automation.filter((r) => r.threadId === subject),
      record: async (rec) => void automation.push(rec),
      measure: async (night) => { if (measured.failing) throw new Error('gh: HTTP 403'); measured.at.push(new Date(clock.at).toISOString()); measured.evals.push(night.evals) },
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
  return { clock, automation, held, collected, measured, hub, input, sent }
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

  it('writes the thread entries of a report with the thread id and its repair, and writes the repair record before its own', async () => {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00' })
    const t = closedStoryThread()
    w.input.issues = [closedIssue()]
    w.input.prs = []
    w.input.threads = [t]
    w.input.launches = [{ threadId: t.threadId, subjectKey: STORY, kind: 'start', createdAt: t.createdAt, autostart: true }]
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    const [record] = reports(w)
    const value = JSON.parse(record?.value ?? '{}') as { kind: string; stalls: Array<{ kind: string; subject: string; threadId?: string; repair?: string }> }
    expect(value.stalls).toEqual([expect.objectContaining({ kind: 'thread-outlives-subject', subject: STORY, threadId: t.threadId, repair: 'settle' })])
    expect(w.automation.map((r) => r.rule)).toEqual(['heal:status-review-settle-finished', 'status-review'])
  })

  it('measures the audit scores once per due day, after the report is written, and writes the report when the measurement throws', async () => {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00' })
    const a = w.hub('hub-a')
    const b = w.hub('hub-b')
    await a.review.sync()
    await b.review.sync()
    await a.advance(NINE)
    await b.advance(NINE)
    expect(reports(w)).toHaveLength(1)
    expect(w.measured.at).toEqual(['2026-12-21T09:00:00.000Z'])
    w.measured.failing = true
    await a.advance(NINE + DAY)
    expect(reports(w)).toHaveLength(2)
    expect(w.measured.at).toHaveLength(1)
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
  function stage(count: number) {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00' })
    const closed = closedStories(count)
    w.input.issues = closed.issues
    w.input.prs = []
    w.input.threads = closed.threads
    w.input.launches = closed.launches
    return { w, ...closed }
  }

  it('settles a finished thread through the heal path and the report names the action and its result', async () => {
    const { w, threads } = stage(1)
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    const id = threads[0]?.threadId ?? ''
    expect(w.sent.calls).toEqual([`recheck ${id}`, `settle ${id} settle-closed`])
    expect(repairsOf(w)).toEqual([expect.objectContaining({ repair: 'settleFinished', subject: 'story:acme/app#100', threadId: id, result: 'repaired' })])
    // The repair wrote the hub's heal record before it settled: rule `heal:<invariant>`, the story as subject, the thread as cause.
    expect(heals(w)).toEqual([expect.objectContaining({ rule: 'heal:status-review-settle-finished', threadId: 'story:acme/app#100', key: id })])
  })

  it('reads the case again right before the repair and skips it when it changed since the report', async () => {
    const { w, threads } = stage(1)
    w.sent.still = false
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    expect(w.sent.calls).toEqual([`recheck ${threads[0]?.threadId}`])
    expect(repairsOf(w)).toEqual([expect.objectContaining({ repair: 'settleFinished', result: 'skipped', detail: expect.stringContaining('changed since the report') })])
    expect(heals(w)).toEqual([])
  })

  it('sends nothing and reports each case skipped while this hub does not hold the class that sends it', async () => {
    const { w } = stage(2)
    w.sent.holds = false
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    expect(w.sent.calls).toEqual([])
    expect(repairsOf(w).map((r) => r.result)).toEqual(['skipped', 'skipped'])
  })

  it('settles at most 25 threads in one run and lists the rest as left for the next run', async () => {
    const { w, threads } = stage(30)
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
    const { w, threads } = stage(2)
    w.sent.failSettle.add(threads[0]?.threadId ?? '')
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    expect(repairsOf(w).map((r) => r.result)).toEqual(['failed', 'repaired'])
    expect(repairsOf(w)[0]?.detail).toContain('the agent refused the settle')
  })

  it('starts a review on the current head of a PR whose newest review names an older head', async () => {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00' })
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    const prKey = w.input.prs[0]?.key ?? ''
    expect(w.sent.calls).toEqual([`recheck ${prKey}`, `review ${prKey}`])
    expect(repairsOf(w)).toEqual([expect.objectContaining({ repair: 'restartReview', subject: prKey, result: 'repaired' })])
    expect(heals(w)).toEqual([expect.objectContaining({ rule: 'heal:status-review-restart-review', threadId: prKey, key: 'b'.repeat(40) })])
  })
})

/** docketship#337 and #371: one nightly run over one hub state that holds a stall of each of the four repair kinds. */
describe('daily status review with a stall of each repair kind (docketship#337, #371)', () => {
  const REPLACED = 'story:acme/app#50' as SubjectKey
  const FAILED = 'story:acme/app#60' as SubjectKey

  function stageAll() {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00' })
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
    // (d) a story whose start failed for a reason the nightly review retries
    const failedRow: StatusReviewInput['rows'][number] = {
      key: FAILED, kind: 'story', presentation: { section: 'needs-you' },
      state: { kind: 'busy', facts: { kind: 'ready' }, work: { kind: 'failed', launch: { threadId: 't60', kind: 'start' }, why: 'internal', at: iso(-DAY) } },
    }
    // (c) the PR the world already holds: its newest review names an older head.
    w.input.issues = [...closed.issues, issue({ key: REPLACED, number: 50, url: 'https://github.com/acme/app/issues/50' })]
    w.input.threads = [...closed.threads, older, newer]
    w.input.launches = [...closed.launches, launchOf(older), launchOf(newer)]
    w.input.rows = [row, failedRow]
    return { w, closedThread: closed.threads[0]?.threadId ?? '', older: older.threadId, newer: newer.threadId }
  }

  it('settles the closed story thread and the replaced thread, starts a review on the PR head and retries the failed start in one run, and the report names each', async () => {
    const { w, closedThread, older, newer } = stageAll()
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    const prKey = w.input.prs[0]?.key ?? ''
    // Each repair rechecks its case, then sends: two settles with their rules, one review and one retry. The newer thread is never touched.
    expect(w.sent.calls).toEqual(expect.arrayContaining([`settle ${closedThread} settle-closed`, `settle ${older} settle-superseded`, `review ${prKey}`, `retry ${FAILED}`]))
    expect(w.sent.calls.filter((c) => c.startsWith('settle '))).toHaveLength(2)
    expect(w.sent.calls.filter((c) => c.startsWith('review '))).toHaveLength(1)
    expect(w.sent.calls.filter((c) => c.startsWith('retry '))).toHaveLength(1)
    expect(w.sent.calls.some((c) => c.includes(newer))).toBe(false)
    expect(reports(w)).toHaveLength(1)
    const repairs = repairsOf(w)
    expect(repairs).toHaveLength(4)
    expect(repairs.map((r) => r.repair).sort()).toEqual(['restartReview', 'retryStart', 'settleFinished', 'settleReplaced'])
    expect(repairs.every((r) => r.result === 'repaired')).toBe(true)
    expect(repairs).toEqual(expect.arrayContaining([
      expect.objectContaining({ repair: 'settleFinished', subject: 'story:acme/app#100', threadId: closedThread, result: 'repaired' }),
      expect.objectContaining({ repair: 'settleReplaced', subject: REPLACED, threadId: older, result: 'repaired' }),
      expect.objectContaining({ repair: 'restartReview', subject: prKey, result: 'repaired' }),
      expect.objectContaining({ repair: 'retryStart', subject: FAILED, result: 'repaired' }),
    ]))
    expect(heals(w)).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'heal:status-review-settle-replaced', threadId: REPLACED, key: older }),
      expect.objectContaining({ rule: 'heal:status-review-settle-finished', threadId: 'story:acme/app#100', key: closedThread }),
      expect.objectContaining({ rule: 'heal:status-review-restart-review', threadId: prKey, key: 'b'.repeat(40) }),
      expect.objectContaining({ rule: 'heal:status-review-retry-start', threadId: FAILED }),
    ]))
  })
})

describe('the nightly review acts on what it finds and asks nothing', () => {
  const failedRow = (n: number, why: 'internal' | 'not-listed' = 'internal'): StatusReviewInput['rows'][number] => ({
    key: `story:acme/app#${n}` as SubjectKey, kind: 'story', presentation: { section: 'needs-you' },
    state: { kind: 'busy', facts: { kind: 'ready' }, work: { kind: 'failed', launch: { threadId: `t${n}`, kind: 'start' }, why, at: iso(-DAY) } },
  })
  const stageRows = (rows: StatusReviewInput['rows']) => {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00' })
    w.input.prs = []
    w.input.issues = []
    w.input.rows = rows
    return w
  }
  const reportAt = (w: ReturnType<typeof world>, n: number) => JSON.parse(reports(w)[n]?.value ?? '{}') as { repairs: Repair[]; stories: string[] }

  it('retries a failed start, and files nothing when the retry goes through', async () => {
    const w = stageRows([failedRow(1)])
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    expect(w.sent.calls).toContain('retry story:acme/app#1')
    expect(reportAt(w, 0).repairs).toEqual([expect.objectContaining({ repair: 'retryStart', result: 'repaired' })])
    expect(w.sent.filed).toEqual([])
  })

  it('files one story for a cause that fails three starts in one night, and names it in the report', async () => {
    const w = stageRows([failedRow(1), failedRow(2), failedRow(3), failedRow(4, 'not-listed')])
    for (const n of [1, 2, 3]) w.sent.failRetry.set(`story:acme/app#${n}`, new Error('git worktree prune failed: spawn git ENOENT'))
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    expect(w.sent.filed).toEqual(['self-heal: start-failed-internal keeps breaking'])
    expect(reportAt(w, 0).stories).toEqual(['https://github.com/docketship/docketship/issues/901'])
  })

  it('files a story when a start it retried has failed again by the next night, and only comments on that story the night after', async () => {
    const w = stageRows([failedRow(1, 'not-listed')])
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    await hub.advance(NINE + DAY)
    expect(w.sent.filed).toEqual([])
    await hub.advance(NINE + 2 * DAY)
    expect(w.sent.filed).toEqual(['self-heal: start-failed-not-listed keeps breaking'])
    await hub.advance(NINE + 3 * DAY)
    expect(w.sent.filed).toHaveLength(1)
  })

  it('files a story for a ready story that autostart passes over on two nights', async () => {
    const w = stageRows([{ key: 'story:acme/app#7' as SubjectKey, kind: 'story', presentation: { section: 'ready' }, state: { kind: 'idle', t3: 'ok', facts: { kind: 'ready' } } }])
    w.input.issues = [issue({ key: 'story:acme/app#7' as SubjectKey, number: 7, updatedAt: iso(-3 * DAY) })]
    w.input.readyNotes = new Map([['acme/app#7', null]])
    w.clock.at = NINE - 60 * MIN
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    expect(w.sent.filed).toEqual([])
    await hub.advance(NINE + DAY)
    expect(w.sent.filed).toEqual(['self-heal: ready-not-started keeps breaking'])
  })

  it('counts a row that no longer offers Retry as skipped, not as a failure', async () => {
    const w = stageRows([failedRow(1)])
    w.sent.failRetry.set('story:acme/app#1', new Conflict('retry is not available on this row'))
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    expect(reportAt(w, 0).repairs).toEqual([expect.objectContaining({ repair: 'retryStart', result: 'skipped' })])
  })
  it('writes the eval night into the report, and the report names a case whose score fell with both scores', async () => {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00' })
    const night: EvalNightReport = { kind: 'scored', costUsd: 1.88, cases: [{ id: 'ship-chained-on-check', passed: 1, conclusive: 3, previous: { passed: 3, conclusive: 3 } }] }
    const asked: string[] = []
    w.held.evals = { night: async (dueAt) => { asked.push(dueAt); return night } }
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    const value = JSON.parse(reports(w)[0]?.value ?? '{}') as { evals?: EvalNightReport }
    expect(asked).toEqual(['2026-12-21T09:00:00.000Z'])
    expect(value.evals).toEqual(night)
    expect(reviewSummary(value as Parameters<typeof reviewSummary>[0]).map((l) => l.text)).toContain('ship-chained-on-check fell from 3/3 to 1/3')
    // docketship#408: the same night reaches the score measurement, which turns it into the eval-pass score.
    expect(w.measured.evals).toEqual([night])
  })

  it('hands the score measurement no eval night while the hub has no eval hook', async () => {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00' })
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    expect(w.measured.evals).toEqual([undefined])
  })

  it('runs the evals once per due instant: a second hub that finds the claim held runs none', async () => {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00' })
    let calls = 0
    w.held.evals = { night: async () => { calls += 1; return { kind: 'no-score', reason: 'x' } } }
    const a = w.hub('hub-a')
    const b = w.hub('hub-b')
    await a.review.sync()
    await b.review.sync()
    w.clock.at = NINE
    for (const hub of [a, b]) for (const timer of hub.live()) timer.fire()
    await Promise.all([a.review.settled(), b.review.settled()])
    expect(calls).toBe(1)
    expect(reports(w)).toHaveLength(1)
  })

  it('still writes the report, with a no-score night, when the eval hook throws', async () => {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00' })
    w.held.evals = { night: async () => { throw new Error('disk full') } }
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    const value = JSON.parse(reports(w)[0]?.value ?? '{}') as { kind: string; evals?: EvalNightReport }
    expect(value.kind).toBe('report')
    expect(value.evals).toEqual({ kind: 'no-score', reason: 'the eval run failed: disk full' })
  })

  it('writes no evals field while the hub has no eval hook', async () => {
    const w = world(NINE - 60 * MIN, { enabled: true, time: '09:00' })
    const hub = w.hub('hub-a')
    await hub.review.sync()
    await hub.advance(NINE)
    expect(JSON.parse(reports(w)[0]?.value ?? '{}')).not.toHaveProperty('evals')
  })
})
