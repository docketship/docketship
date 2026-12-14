// reqts/parallel-attempts.md, "The core derives an attempt group's state": deriveGroup turns launch records, thread work and PR facts into
// running, comparing, kept or abandoned, and present() gives each state a section, a label and an action list (reqts/row-lifecycle.md §1 invariant 3).
import { describe, expect, it } from 'vitest'
import { COMPARE_DAYS, deriveGroup, type AttemptGroup, type AttemptGroupInput, type AttemptPr, type AttemptRecord, type GroupRecord } from '../../../src/core/attempt-group.js'
import { present } from '../../../src/core/present.js'
import { storyNumberOfBranch } from '../../../src/core/story-branch.js'
import { DEFAULT_REPO_POLICY, SECTIONS, type BusyWork, type PresentAnnotations, type RowState, type Work } from '../../../src/core/model.js'

const none: PresentAnnotations = { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }
const STARTED = '2026-11-25T00:00:00.000Z'
const NOW = '2026-11-25T12:00:00.000Z'

const attempt = (index: number, over: Partial<AttemptRecord> = {}): AttemptRecord => ({
  index, threadId: `dk.abc.a${index}`, branch: `story/2646-a-since-read-a${index}`, model: `model-${index}`, launchFailed: false, settledAt: null, ...over,
})
const record = (attempts: AttemptRecord[], over: Partial<GroupRecord> = {}): GroupRecord => ({ startedAt: STARTED, attempts, decision: null, ...over })
const thread = (index: number) => ({ threadId: `dk.abc.a${index}` })
const working = (index: number): Work => ({ kind: 'working', thread: thread(index), lastActivityAt: NOW })
const endedWork = (index: number): Work => ({ kind: 'ended', thread: thread(index), ending: { kind: 'claims-done' }, draining: false })
const askedWork = (index: number, text = 'Keep the old column?'): Work => ({ kind: 'ended', thread: thread(index), ending: { kind: 'question', text }, draining: false })
const askingWork = (index: number, question = 'Which index should the attempt use?'): Work => ({ kind: 'asking', thread: thread(index), question })
const openPr = (n: number, checks: AttemptPr['checks'] = 'success'): AttemptPr => ({ ref: `o/r#${n}`, state: 'open', checks })
const worksOf = (...w: Work[]) => new Map(w.map((work, i) => [`dk.abc.a${i + 1}`, work]))
const prsOf = (...p: Array<AttemptPr | null>) => new Map(p.flatMap((pr, i) => (pr === null ? [] : [[`dk.abc.a${i + 1}`, pr] as const])))

describe('deriveGroup', () => {
  it('reads running while any attempt thread is still working', () => {
    const group = deriveGroup(record([attempt(1), attempt(2)]), worksOf(working(1), endedWork(2)), prsOf(null, openPr(11)), NOW)
    expect(group.kind).toBe('running')
    expect(group.attempts.map((a) => a.index)).toEqual([1, 2])
  })

  it('three attempts, two ended with open PRs and one failed, derive comparing', () => {
    const failed: Work = { kind: 'failed', launch: { threadId: 'dk.abc.a3', kind: 'start' }, why: { code: 'launch-error', text: 'x' } as never, at: NOW }
    const group = deriveGroup(
      record([attempt(1, { settledAt: '2026-11-25T03:00:00.000Z' }), attempt(2, { settledAt: '2026-11-25T05:00:00.000Z' }), attempt(3, { launchFailed: true })]),
      worksOf(endedWork(1), endedWork(2), failed),
      prsOf(openPr(11), openPr(12), null),
      NOW,
    )
    expect(group).toMatchObject({ kind: 'comparing', since: '2026-11-25T05:00:00.000Z', overdue: false })
  })

  it('a passed deadline derives comparing with an overdue flag and no pick', () => {
    const since = '2026-11-25T00:00:00.000Z'
    const rec = record([attempt(1, { settledAt: since }), attempt(2, { settledAt: since })])
    const works = worksOf(endedWork(1), endedWork(2))
    const prs = prsOf(openPr(11), openPr(12))
    const late = new Date(Date.parse(since) + COMPARE_DAYS * 86_400_000 + 1).toISOString()
    const group = deriveGroup(rec, works, prs, late)
    expect(group).toMatchObject({ kind: 'comparing', overdue: true, deadline: new Date(Date.parse(since) + COMPARE_DAYS * 86_400_000).toISOString() })
    expect(group).not.toHaveProperty('keptIndex')
    const onTime = deriveGroup(rec, works, prs, new Date(Date.parse(since) + COMPARE_DAYS * 86_400_000).toISOString())
    expect(onTime).toMatchObject({ kind: 'comparing', overdue: false })
  })

  it('an attempt whose PR checks settled counts as done even while its thread runs', () => {
    const group = deriveGroup(record([attempt(1), attempt(2)]), worksOf(working(1), working(2)), prsOf(openPr(11, 'success'), openPr(12, 'failure')), NOW)
    expect(group.kind).toBe('comparing')
  })

  it('an open PR with pending checks and a working thread stays running', () => {
    const group = deriveGroup(record([attempt(1), attempt(2)]), worksOf(working(1), endedWork(2)), prsOf(openPr(11, 'pending'), openPr(12)), NOW)
    expect(group.kind).toBe('running')
  })

  it('every attempt ended with no PR derives abandoned all-failed', () => {
    const group = deriveGroup(record([attempt(1), attempt(2)]), worksOf(endedWork(1), endedWork(2)), prsOf(null, null), NOW)
    expect(group).toMatchObject({ kind: 'abandoned', reason: 'all-failed' })
  })

  it('a kept decision derives kept and ignores later events', () => {
    const rec = record([attempt(1), attempt(2)], { decision: { kind: 'kept', index: 2, at: NOW } })
    const group = deriveGroup(rec, worksOf(working(1), endedWork(2)), prsOf(null, { ref: 'o/r#12', state: 'merged', checks: 'success' }), NOW)
    expect(group).toMatchObject({ kind: 'kept', keptIndex: 2, at: NOW })
  })

  it('an owner or budget decision derives abandoned with that reason', () => {
    const rec = (reason: 'owner' | 'budget') => record([attempt(1), attempt(2)], { decision: { kind: 'abandoned', reason, at: NOW } })
    expect(deriveGroup(rec('owner'), worksOf(working(1), working(2)), prsOf(), NOW)).toMatchObject({ kind: 'abandoned', reason: 'owner' })
    expect(deriveGroup(rec('budget'), worksOf(working(1), working(2)), prsOf(), NOW)).toMatchObject({ kind: 'abandoned', reason: 'budget' })
  })

  it('an attempt ended on a question is not done, so a group with no open PR does not derive abandoned all-failed (#4217)', () => {
    const group = deriveGroup(record([attempt(1), attempt(2)]), worksOf(askedWork(1), endedWork(2)), prsOf(null, null), NOW)
    expect(group.kind).toBe('running')
    const waitOnOwner: Work = { kind: 'ended', thread: thread(1), ending: { kind: 'waiting-on', pr: null, text: 'pick a column', wait: { kind: 'james' } }, draining: false }
    expect(deriveGroup(record([attempt(1), attempt(2)]), worksOf(waitOnOwner, endedWork(2)), prsOf(null, null), NOW).kind).toBe('running')
  })

  it('a thread whose state is unknown keeps the group running', () => {
    const unknown: Work = { kind: 'unknown', why: { code: 't3-unreachable' } as never }
    expect(deriveGroup(record([attempt(1), attempt(2)]), worksOf(unknown, endedWork(2)), prsOf(null, openPr(12)), NOW).kind).toBe('running')
  })
})

describe('present() for an attempt group', () => {
  const three = [attempt(1), attempt(2), attempt(3)]
  const two = [attempt(1), attempt(2)]
  const settled = '2026-11-25T00:00:00.000Z'
  const inputs: Array<{ name: string; kind: AttemptGroup['kind']; input: AttemptGroupInput }> = [
    { name: 'running', kind: 'running', input: { record: record(three), works: worksOf(working(1), working(2), endedWork(3)), prs: prsOf(), now: NOW } },
    {
      name: 'comparing', kind: 'comparing',
      input: { record: record(three.map((a) => ({ ...a, settledAt: settled }))), works: worksOf(endedWork(1), endedWork(2), endedWork(3)), prs: prsOf(openPr(11), openPr(12), openPr(13)), now: NOW },
    },
    {
      name: 'comparing overdue', kind: 'comparing',
      input: { record: record(two.map((a) => ({ ...a, settledAt: settled }))), works: worksOf(endedWork(1), endedWork(2)), prs: prsOf(openPr(11), openPr(12)), now: '2026-12-01T00:00:00.000Z' },
    },
    { name: 'kept', kind: 'kept', input: { record: record(two, { decision: { kind: 'kept', index: 2, at: NOW } }), works: worksOf(endedWork(1), endedWork(2)), prs: prsOf(), now: NOW } },
    { name: 'abandoned owner', kind: 'abandoned', input: { record: record(two, { decision: { kind: 'abandoned', reason: 'owner', at: NOW } }), works: worksOf(working(1), working(2)), prs: prsOf(), now: NOW } },
    { name: 'abandoned budget', kind: 'abandoned', input: { record: record(two, { decision: { kind: 'abandoned', reason: 'budget', at: NOW } }), works: worksOf(working(1), working(2)), prs: prsOf(), now: NOW } },
    { name: 'abandoned all-failed', kind: 'abandoned', input: { record: record(two), works: worksOf(endedWork(1), endedWork(2)), prs: prsOf(), now: NOW } },
  ]
  const idle: RowState = { kind: 'idle', facts: { kind: 'ready' }, t3: 'ok' }
  const run = (state: RowState, input: AttemptGroupInput) => present(state, none, DEFAULT_REPO_POLICY, { kind: 'story', attemptGroup: input })
  const of = (name: string) => inputs.find((c) => c.name === name)!.input

  it('the cases cover every group state', () => {
    expect(new Set(inputs.map((c) => deriveGroup(c.input.record, c.input.works, c.input.prs, c.input.now).kind))).toEqual(new Set(['running', 'comparing', 'kept', 'abandoned']))
    for (const c of inputs) expect(deriveGroup(c.input.record, c.input.works, c.input.prs, c.input.now).kind, c.name).toBe(c.kind)
  })

  it.each(inputs)('$name gives a section, a label and an action list', ({ input }) => {
    const p = run(idle, input)
    expect(SECTIONS).toContain(p.section)
    expect(p.label.length).toBeGreaterThan(0)
    expect(p.actions.length).toBeGreaterThan(0)
  })

  it('names the section and label each state sets (reqts/parallel-attempts.md, Effect on the story row)', () => {
    expect(run(idle, of('running'))).toMatchObject({ section: 'running', label: '3 attempts running' })
    expect(run(idle, of('comparing'))).toMatchObject({ section: 'needs-you', need: 'review', label: 'Compare 3 attempts' })
    expect(run(idle, of('comparing overdue'))).toMatchObject({ section: 'needs-you', need: 'review', label: 'Compare 2 attempts (overdue)' })
    expect(run(idle, of('abandoned owner'))).toMatchObject({ section: 'ready', label: 'Attempts abandoned' })
  })

  it('a running group with attempt 2 ended on a question presents needs-you naming attempt 2, and the reply goes to its thread (#4217)', () => {
    const input: AttemptGroupInput = { record: record(three), works: worksOf(working(1), askedWork(2), working(3)), prs: prsOf(), now: NOW }
    const p = run(idle, input)
    expect(p).toMatchObject({ section: 'needs-you', need: 'answer', primary: 'reply', replyTo: { threadId: 'dk.abc.a2', index: 2 } })
    expect(p.label).toContain('Attempt 2')
    expect(p.label).toContain('Keep the old column?')
    expect(p.actions.map((a) => a.op)).toEqual(expect.arrayContaining(['reply', 'open', 'stop']))
  })

  it('a running group with attempt 2 asking on a live thread while 1 and 3 work presents needs-you naming attempt 2 (#4210)', () => {
    const input: AttemptGroupInput = { record: record(three), works: worksOf(working(1), askingWork(2), working(3)), prs: prsOf(), now: NOW }
    const p = run(idle, input)
    expect(p).toMatchObject({ section: 'needs-you', need: 'answer', primary: 'reply', replyTo: { threadId: 'dk.abc.a2', index: 2 } })
    expect(p.label).toContain('Attempt 2')
    expect(p.label).toContain('Which index should the attempt use?')
    expect(p.actions.map((a) => a.op)).toEqual(expect.arrayContaining(['reply', 'open', 'stop']))
  })

  it('a running group whose attempts all work presents section running and no reply target (#4210)', () => {
    const input: AttemptGroupInput = { record: record(three), works: worksOf(working(1), working(2), working(3)), prs: prsOf(), now: NOW }
    const p = run(idle, input)
    expect(p).toMatchObject({ section: 'running', label: '3 attempts running' })
    expect(p).not.toHaveProperty('replyTo')
  })

  it('attempts 2 and 3 both asking on live threads name attempt 2, and a live ask on 3 with an ended question on 2 still names 2 (#4210)', () => {
    const live: AttemptGroupInput = { record: record(three), works: worksOf(working(1), askingWork(2), askingWork(3)), prs: prsOf(), now: NOW }
    expect(run(idle, live)).toMatchObject({ replyTo: { threadId: 'dk.abc.a2', index: 2 } })
    const mixed: AttemptGroupInput = { record: record(three), works: worksOf(working(1), askedWork(2), askingWork(3)), prs: prsOf(), now: NOW }
    expect(run(idle, mixed)).toMatchObject({ replyTo: { threadId: 'dk.abc.a2', index: 2 } })
  })

  it('the lowest-numbered attempt that asks is the one the row names', () => {
    const input: AttemptGroupInput = { record: record(three), works: worksOf(working(1), askedWork(3), askedWork(2)), prs: prsOf(), now: NOW }
    expect(run(idle, input)).toMatchObject({ replyTo: { threadId: 'dk.abc.a2', index: 2 } })
  })

  it('a running group with attempt 2 asking presents a discuss action on that attempt\'s thread and a card naming attempt 2 and its question (#4666)', () => {
    const input: AttemptGroupInput = { record: record(three), works: worksOf(working(1), askingWork(2, 'Which index should the attempt use?'), working(3)), prs: prsOf(), now: NOW }
    const p = run(idle, input)
    expect(p.actions.map((a) => a.op)).toContain('discuss')
    expect(p.replyTo).toEqual({ threadId: 'dk.abc.a2', index: 2 })
    expect(p.decision?.question).toContain('Attempt 2')
    expect(p.decision?.question).toContain('Which index should the attempt use?')
    expect(p.decision?.options.map((o) => o.op)).toContain('reply')
  })

  it('an attempt that ended on a question gets the same discuss action and card (#4666)', () => {
    const input: AttemptGroupInput = { record: record(three), works: worksOf(working(1), askedWork(2), working(3)), prs: prsOf(), now: NOW }
    const p = run(idle, input)
    expect(p.actions.map((a) => a.op)).toContain('discuss')
    expect(p.decision?.question).toContain('Attempt 2')
    expect(p.decision?.question).toContain('Keep the old column?')
  })

  it('a running group with no attempt asking presents no discuss action and no card (#4666)', () => {
    const input: AttemptGroupInput = { record: record(three), works: worksOf(working(1), working(2), working(3)), prs: prsOf(), now: NOW }
    const p = run(idle, input)
    expect(p.actions.map((a) => a.op)).not.toContain('discuss')
    expect(p).not.toHaveProperty('decision')
  })

  // docketship#211 replaces the #4666 Won't: a comparing row is a needs-you row, so it gets Discuss and a card like every other one.
  it('a comparing group presents a discuss action and a card', () => {
    const p = run(idle, of('comparing'))
    expect(p.actions.map((a) => a.op)).toContain('discuss')
    expect(p.decision?.question).toBe('Compare the 3 finished attempts and pick which one to keep?')
  })

  it('a comparing group keeps its presentation and carries no reply target (#4217 Won\'t)', () => {
    expect(run(idle, of('comparing'))).not.toHaveProperty('replyTo')
  })

  it('kept leaves the story row to its normal facts', () => {
    const state: RowState = { kind: 'idle', facts: { kind: 'in-review', prs: [{ repo: 'o/r', number: 12, url: 'https://github.com/o/r/pull/12' }] }, t3: 'ok' }
    const plain = present(state, none, DEFAULT_REPO_POLICY, { kind: 'story' })
    expect(run(state, of('kept'))).toEqual(plain)
  })

  // docketship#4103: the other attempts' threads settle after Keep this one; a thread T3 refused to settle, or a PR GitHub refused to close, shows as a Retry on the row.
  describe('a kept group that still owes a settle', () => {
    const state: RowState = { kind: 'idle', facts: { kind: 'in-review', prs: [{ repo: 'o/r', number: 12, url: 'https://github.com/o/r/pull/12' }] }, t3: 'ok' }
    const kept = (attempts: AttemptRecord[], prs: Array<AttemptPr | null>): AttemptGroupInput => ({
      record: record(attempts, { decision: { kind: 'kept', index: 2, at: NOW } }), works: worksOf(endedWork(1), endedWork(2), endedWork(3)), prs: prsOf(...prs), now: NOW,
    })

    it('labels the live thread and lists Retry first', () => {
      const presented = run(state, kept([attempt(1, { threadSettled: true }), attempt(2), attempt(3, { threadSettled: false })], [null, openPr(12), null]))
      expect(presented.label).toBe('settling attempt 3')
      expect(presented.actions[0]).toEqual({ op: 'keep-attempt' })
    })

    it('names every attempt that still owes one', () => {
      const presented = run(state, kept([attempt(1, { threadSettled: false }), attempt(2), attempt(3, { threadSettled: false })], [null, openPr(12), null]))
      expect(presented.label).toBe('settling attempts 1, 3')
    })

    it('counts an attempt PR that is still open as owed, and never counts the kept attempt', () => {
      const presented = run(state, kept([attempt(1, { threadSettled: true }), attempt(2, { threadSettled: false }), attempt(3, { threadSettled: true })], [openPr(11), openPr(12), null]))
      expect(presented.label).toBe('settling attempt 1')
    })

    it('reads as the normal row once every other thread is settled and every other PR is closed', () => {
      const settled = kept([attempt(1, { threadSettled: true }), attempt(2), attempt(3, { threadSettled: true })], [null, openPr(12), null])
      expect(run(state, settled)).toEqual(present(state, none, DEFAULT_REPO_POLICY, { kind: 'story' }))
    })
  })

  it('a row with no group presents as before', () => {
    const busyState: RowState = { kind: 'busy', work: working(1) as BusyWork, facts: { kind: 'ready' } }
    expect(present(busyState, none, DEFAULT_REPO_POLICY, { kind: 'story' }).section).toBe('running')
  })
})

describe('attempt branches', () => {
  it('story/2646-a-since-read-a2 resolves to story 2646 through storyNumberOfBranch', () => {
    expect(storyNumberOfBranch('story/2646-a-since-read-a2')).toBe(2646)
    expect(storyNumberOfBranch('story/HUBLOAD-2646-a-since-read-a4')).toBe(2646)
    expect(storyNumberOfBranch('story/2646-a1')).toBe(2646)
  })
})
