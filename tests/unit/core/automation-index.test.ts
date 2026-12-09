// #1944: explainDue looks a thread's automation records up through one per-call index, not one scan of the whole list per thread.
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { explainDue, type DueInput } from '../../../src/core/automation.js'
import { DEFAULT_BUDGETS, type AutomationRecord, type Ending, type Facts, type MessageFacts, type PrSnapshot, type Row, type SubjectKey, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import { issueFacts } from '../../helpers/core-row-source.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const MIN = 60_000
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString()
const FIXTURE = new URL('../../fixtures/automation/explain-due-300x3000.json', import.meta.url)

const readyStory: Facts = { kind: 'ready' }
const RULES: AutomationRecord['rule'][] = ['nudge', 'wake', 'goal', 'settle-untyped', 'wake-observation', 'settle-stalled', 'close-claimed']
const STATUSES = ['sent', 'pending', 'dropped', undefined] as const


const baseThread = (threadId: string, messages: MessageFacts[], over: Partial<ThreadFacts> = {}): ThreadFacts => ({
  threadId, createdAt: ago(500 * MIN), updatedAt: ago(2 * MIN), settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null,
  relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [{ status: 'completed', ordinal: 1, requestedAt: ago(300 * MIN), runId: null }],
  messages, openUserInput: null, subagents: [], ...over,
})
const assistant = (id: string, text: string, minutesAgo: number): MessageFacts => ({ id, role: 'assistant', createdAt: ago(minutesAgo * MIN), text, streaming: false, createdBy: null })
const baseRow = (key: SubjectKey, facts: Facts, ending: Ending | null, threadId: string): Row => ({
  key, kind: 'story', repo: 'o/r', title: key, url: 'https://github.com/o/r/issues/1',
  state: ending === null ? { kind: 'idle', facts, t3: 'ok' } : { kind: 'busy', work: { kind: 'ended', thread: { threadId }, ending, draining: false }, facts },
  presentation: { section: 'running', label: 'x', actions: [] },
  annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false },
  hidden: false,
})
const snapshot = (number: number, headSha: string): PrSnapshot => ({
  key: `pr:o/r#${number}`, repo: 'o/r', number, title: 'pr', url: `https://github.com/o/r/pull/${number}`, isDraft: false, checks: 'pending', mergeable: 'MERGEABLE',
  reviewDecision: null, headRef: 'b', baseRef: 'develop', headSha, labels: [], createdAt: ago(7 * 60 * MIN), body: '', files: [], filesTruncated: false, closes: [], reviewedSha: null,
})

/** One thread and row per remaining rule, so the fixture holds a due decision for each. Story numbers start at 10000. */
function addScenarios(input: DueInput): void {
  const threads = input.allThreads as Map<string, ThreadFacts>
  const bound = input.bound as Map<SubjectKey, ThreadFacts[]>
  const rows = input.rows as Row[]
  const issues = input.issues as unknown[]
  const prs = input.prs as PrSnapshot[]
  const add = (n: number, thread: ThreadFacts, facts: Facts, ending: Ending | null, issue = true): SubjectKey => {
    const key = `story:o/r#${n}` as SubjectKey
    threads.set(thread.threadId, thread)
    bound.set(key, [thread])
    rows.push(baseRow(key, facts, ending, thread.threadId))
    if (issue) issues.push(issueFacts('o/r', n))
    return key
  }
  const silent: Ending = { kind: 'silent' }
  // goal: the newest assistant message carries a GOAL line.
  add(10001, baseThread('g1', [assistant('g1a', 'plan\nGOAL: ship the thing', 30)]), readyStory, silent)
  // wake: a check wait on a listed PR. stop-wakes: a check wait on a PR the snapshot does not list.
  const prRef = (number: number) => ({ repo: 'o/r', number, url: `https://github.com/o/r/pull/${number}` })
  prs.push(snapshot(9001, 'sha9001'))
  add(10002, baseThread('w1', [assistant('w1a', 'WAITING ON CHECKS', 30)]), readyStory, { kind: 'waiting-on', pr: prRef(9001), text: 'WAITING ON CHECKS', wait: { kind: 'checks', pr: prRef(9001) } })
  add(10003, baseThread('s1', [assistant('s1a', 'WAITING ON CHECKS', 30)]), readyStory, { kind: 'waiting-on', pr: prRef(9002), text: 'WAITING ON CHECKS', wait: { kind: 'checks', pr: prRef(9002) } })
  // settle-untyped: a silent reply three hours old and a nudge sent before it.
  add(10004, baseThread('u1', [assistant('u1a', 'done?', 180)]), readyStory, silent)
  input.automation = [...input.automation, { threadId: 'u1', rule: 'nudge', key: 'older', value: null, at: ago(170 * MIN), status: 'sent' }]
  // settle-blocked: a wait on a named person.
  add(10005, baseThread('b1', [assistant('b1a', 'WAITING ON PERSON @alice', 30)]), readyStory, { kind: 'waiting-on', pr: null, text: 'WAITING ON PERSON @alice', wait: { kind: 'person', login: 'alice' } })
  // settle-on-done: the done claim on a closed story.
  add(10006, baseThread('d1', [assistant('d1a', 'YOU CAN SETTLE THIS ISSUE NOW', 30)]), { kind: 'closed', how: 'done', reviewItems: [] }, { kind: 'claims-done' })
  // close-claimed: a settled thread's done claim on a story that reads done-claimed with autoClose.
  add(10007, baseThread('c1', [assistant('c1a', 'YOU CAN SETTLE THIS ISSUE NOW', 30)], { settledAt: ago(20 * MIN), branch: 'story/10007-the-thing' }), { kind: 'needs-owner', need: 'done-claimed', autoClose: true, detail: 'x' } as Facts, null)
  // settle-superseded: two dk. threads on one subject, the older one finished.
  const sub = 'story:o/r#10008' as SubjectKey
  const oldId = threadIdFor(sub, 'old')
  const newId = threadIdFor(sub, 'new')
  const older = baseThread(oldId, [assistant('x1a', 'hi', 400)], { createdAt: ago(480 * MIN) })
  const newer = baseThread(newId, [assistant('x2a', 'hi', 40)], { createdAt: ago(60 * MIN), runs: [{ status: 'running', ordinal: 1, requestedAt: ago(50 * MIN), runId: null }] })
  threads.set(oldId, older)
  threads.set(newId, newer)
  bound.set(sub, [older, newer])
  // Records that must not leak between threads: a foreign threadId sharing keys and message ids, and an auto-merge record keyed by a PR head sha.
  const foreign: AutomationRecord[] = ['a5', 'u5', 'older', 'g1a', 'c1a'].map((id, n) => ({ threadId: `ghost${n}`, rule: n % 2 === 0 ? 'nudge' : 'goal', key: id, value: null, at: ago(10 * MIN), status: 'sent', messageId: id }))
  input.automation = [...input.automation, ...foreign, { threadId: 't1', rule: 'auto-merge', key: 'sha9001', value: null, at: ago(10 * MIN), status: 'sent' }]
}

/** Deterministic input: `threadCount` threads, `recordCount` records spread across them, every thread an ended story row. */
function build(threadCount: number, recordCount: number): DueInput {
  const threads: ThreadFacts[] = []
  const rows: Row[] = []
  const issues = []
  for (let i = 0; i < threadCount; i++) {
    const threadId = `t${i}`
    const messages: MessageFacts[] = [
      { id: `u${i}`, role: 'user', createdAt: ago((400 + (i % 7)) * MIN), text: 'go', streaming: false, createdBy: null },
      { id: `a${i}`, role: 'assistant', createdAt: ago((200 + (i % 90)) * MIN), text: 'hello', streaming: false, createdBy: null },
      ...(i % 5 === 0 ? [{ id: `b${i}`, role: 'user' as const, createdAt: ago(100 * MIN), text: 'again', streaming: false, createdBy: null }] : []),
    ]
    threads.push({
      threadId, createdAt: ago(500 * MIN), updatedAt: ago(2 * MIN), settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null,
      relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [{ status: 'completed', ordinal: 1, requestedAt: ago(300 * MIN), runId: null }],
      messages, openUserInput: null, subagents: [],
    })
    const key = `story:o/r#${i + 1}` as const
    rows.push({
      key, kind: 'story', repo: 'o/r', title: key, url: 'https://github.com/o/r/issues/1',
      state: { kind: 'busy', work: { kind: 'ended', thread: { threadId }, ending: { kind: 'silent' }, draining: false }, facts: readyStory },
      presentation: { section: 'running', label: 'x', actions: [] },
      annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false },
      hidden: false,
    })
    issues.push(issueFacts('o/r', i + 1))
  }
  const automation: AutomationRecord[] = []
  for (let n = 0; n < recordCount; n++) {
    const i = (n * 7) % threadCount
    const rule = RULES[n % RULES.length]!
    const status = STATUSES[n % STATUSES.length]
    automation.push({
      threadId: `t${i}`, rule, key: n % 3 === 0 ? `a${i}` : null, value: null, at: ago((30 + (n % 400)) * MIN),
      ...(status === undefined ? {} : { status }),
      ...(n % 11 === 0 ? { messageId: `a${i}` } : n % 13 === 0 ? { messageId: `u${i}` } : {}),
      ...(n % 4 === 1 ? { attemptedAt: ago((20 + (n % 300)) * MIN) } : {}),
    })
  }
  const input: DueInput = {
    rows, bound: new Map(rows.map((r, i) => [r.key, [threads[i]!]])), allThreads: new Map(threads.map((t) => [t.threadId, t])),
    launches: [], automation, prs: [], issues, budgets: DEFAULT_BUDGETS, now: NOW,
  }
  addScenarios(input)
  return input
}

/** Counts every call that walks the whole array: the Array methods and the iterator. */
function counted(records: AutomationRecord[]): { records: AutomationRecord[]; walks: () => number } {
  let walks = 0
  const walkers = new Set<string | symbol>(['filter', 'flatMap', 'some', 'find', 'map', 'reduce', 'forEach', 'every', 'findLast', 'findIndex', 'indexOf', 'includes', 'slice', Symbol.iterator])
  const proxy = new Proxy(records, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value === 'function' && walkers.has(prop)) return (...args: unknown[]) => { walks += 1; return value.apply(receiver, args) }
      return value
    },
  })
  return { records: proxy, walks: () => walks }
}

describe('explainDue automation index (#1944)', () => {
  it('returns the output frozen from the unindexed code for 300 threads and 3000 records', () => {
    const result = explainDue(build(300, 3000))
    if (process.env.WRITE_FIXTURE === '1') writeFileSync(FIXTURE, JSON.stringify(result))
    if (process.env.PRINT_DUE === '1') console.log('DUE', JSON.stringify(Object.fromEntries([...new Set(result.actions.map((a) => a.rule))].map((r) => [r, result.actions.filter((a) => a.rule === r).length]))))
    expect(JSON.parse(JSON.stringify(result))).toEqual(JSON.parse(readFileSync(FIXTURE, 'utf8')))
    // settle-superseded records no decision, so its action stands in.
    const due = new Set([...result.decisions.filter((d) => d.verdict === 'due').map((d) => d.rule), ...result.actions.map((a) => a.rule)])
    for (const rule of ['goal', 'wake', 'stop-wakes', 'settle-untyped', 'settle-blocked', 'settle-on-done', 'close-claimed', 'settle-superseded', 'settle-stalled', 'nudge']) expect(due, rule).toContain(rule)
  })

  it('walks the record list a bounded number of times per call, whatever the thread count', () => {
    const small = build(30, 300)
    const large = build(300, 3000)
    const a = counted(small.automation as AutomationRecord[])
    const b = counted(large.automation as AutomationRecord[])
    explainDue({ ...small, automation: a.records })
    explainDue({ ...large, automation: b.records })
    expect(b.walks()).toBeGreaterThan(0)
    expect(b.walks()).toBeLessThanOrEqual(3)
    expect(b.walks()).toBe(a.walks())
  })
})

describe('explainDue subject lookup (#2095)', () => {
  /** Counts every walk of the bound map: the iterator, entries, keys, values and forEach. */
  function countedBound(bound: DueInput['bound']): { bound: DueInput['bound']; walks: () => number } {
    let walks = 0
    const walkers = new Set<string | symbol>(['entries', 'keys', 'values', 'forEach', Symbol.iterator])
    const proxy = new Proxy(bound as Map<SubjectKey, readonly ThreadFacts[]>, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target)
        if (typeof value !== 'function') return value
        if (walkers.has(prop)) return (...args: unknown[]) => { walks += 1; return value.apply(target, args) }
        return value.bind(target)
      },
    })
    return { bound: proxy, walks: () => walks }
  }

  it('walks the bound map the same number of times for 30 threads and 300 threads', () => {
    const small = build(30, 300)
    const large = build(300, 3000)
    const a = countedBound(small.bound)
    const b = countedBound(large.bound)
    explainDue({ ...small, bound: a.bound })
    explainDue({ ...large, bound: b.bound })
    expect(b.walks()).toBeGreaterThan(0)
    expect(b.walks()).toBe(a.walks())
  })
})
