import { describe, expect, it } from 'vitest'
import type { Brief } from '../../../src/core/brief.js'
import { due, explainDue } from '../../../src/core/automation.js'
import { deriveRows } from '../../../src/core/derive.js'
import { prFacts } from '../../../src/core/facts.js'
import { progressFingerprint } from '../../../src/core/wake-gate.js'
import {
  DEFAULT_BUDGETS,
  DEFAULT_REPO_POLICY,
  NO_STORIES_HEADING,
  OWNER_WAIT,
  type AutomationAction,
  type AutomationRecord,
  type Ending,
  type Facts,
  type IssueFacts,
  type LaunchRecord,
  type MessageFacts,
  type PolicySnapshot,
  type PrSnapshot,
  type RepoPolicy,
  type Row,
  type RunFacts,
  type RunStatus,
  type SubjectKey,
  type ThreadFacts,
  type Work,
} from '../../../src/core/model.js'
import { classifyEnding, threadIdFor } from '../../../src/core/work.js'
import { issueFacts } from '../../helpers/core-row-source.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const MIN = 60_000
const STORY: SubjectKey = 'story:o/r#1'
const PR: SubjectKey = 'pr:o/r#12'

const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString()

let seq = 0
function msg(over: Partial<MessageFacts> = {}): MessageFacts {
  seq += 1
  return { id: `m${seq}`, role: 'assistant', createdAt: ago(MIN), text: 'hello', streaming: false, createdBy: null, ...over }
}
function run(status: RunStatus, ordinal = 1): RunFacts {
  return { status, ordinal, requestedAt: ago(5 * MIN), runId: null }
}
function thread(over: Partial<ThreadFacts> = {}): ThreadFacts {
  seq += 1
  return {
    threadId: `t${seq}`,
    createdAt: ago(20 * MIN),
    updatedAt: ago(2 * MIN),
    settledAt: null,
    archivedAt: null,
    deletedAt: null,
    lastVisitedAt: null,
    branch: null,
    relationshipToParent: null,
    parentThreadId: null,
    pullRequests: [],
    runs: [run('completed')],
    messages: [],
    openUserInput: null,
    subagents: [],
    ...over,
  }
}
function row(key: SubjectKey, facts: Facts, w: Work | null): Row {
  const kind = key.startsWith('pr:') ? 'pr' : 'story'
  return {
    key,
    kind,
    repo: 'o/r',
    title: key,
    url: `https://github.com/o/r/issues/1`,
    state: w === null || w.kind === 'none' || w.kind === 'unknown' ? { kind: 'idle', facts, t3: 'ok' } : { kind: 'busy', work: w, facts },
    presentation: { section: 'running', label: 'x', actions: [] },
    annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false },
    hidden: false,
  }
}
function ended(t: ThreadFacts, ending: Ending, draining = false): Work {
  return { kind: 'ended', thread: { threadId: t.threadId }, ending, draining }
}
function working(t: ThreadFacts): Work {
  return { kind: 'working', thread: { threadId: t.threadId }, lastActivityAt: ago(MIN) }
}
function rec(threadId: string, rule: AutomationRecord['rule'], over: Partial<AutomationRecord> = {}): AutomationRecord {
  return { threadId, rule, key: null, value: null, at: ago(10 * MIN), ...over }
}
function pr(over: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    key: PR,
    repo: 'o/r',
    number: 12,
    title: 'pr',
    url: 'https://github.com/o/r/pull/12',
    isDraft: false,
    checks: 'success',
    mergeable: 'MERGEABLE',
    reviewDecision: null,
    headRef: 'b',
    baseRef: 'develop',
    headSha: 'abc123',
    labels: [],
    createdAt: ago(7 * 60 * MIN),
    body: '',
    files: [],
    filesTruncated: false,
    closes: [],
    reviewedSha: null,
    ...over,
  }
}

interface Setup {
  rows?: Row[]
  threads?: ThreadFacts[]
  bound?: Array<[SubjectKey, ThreadFacts[]]>
  launches?: LaunchRecord[]
  automation?: AutomationRecord[]
  prs?: PrSnapshot[]
  issues?: IssueFacts[]
  policy?: PolicySnapshot
}
function run_(s: Setup): AutomationAction[] {
  const threads = s.threads ?? []
  return due({
    rows: s.rows ?? [],
    bound: new Map(s.bound ?? []),
    allThreads: new Map(threads.map((t) => [t.threadId, t])),
    launches: s.launches ?? [],
    automation: s.automation ?? [],
    prs: s.prs ?? [],
    issues: s.issues ?? [],
    ...(s.policy === undefined ? {} : { policy: s.policy }),
    budgets: DEFAULT_BUDGETS,
    now: NOW,
  })
}

const closedStory: Facts = { kind: 'closed', how: 'done', reviewItems: [] }
const readyStory: Facts = { kind: 'ready' }

describe('settle-stalled (#997)', () => {
  it('selects the newest message of any role and ignores an older assistant ending', () => {
    const t = thread({ messages: [msg({ role: 'assistant', text: 'YOU CAN SETTLE THIS ISSUE NOW', createdAt: ago(2 * MIN) }), msg({ id: 'last-user', role: 'user', createdAt: ago(MIN) })] })
    expect(run_({ threads: [t], bound: [[STORY, [t]]], issues: [issueFacts('o/r', 1)], rows: [row(STORY, closedStory, ended(t, { kind: 'claims-done' }))] })).toEqual([
      { rule: 'settle-stalled', threadId: t.threadId, subject: STORY, messageId: 'last-user', ordinal: 1 },
    ])
  })

  it('does not settle when the newest message is an assistant or system message', () => {
    for (const role of ['assistant', 'system'] as const) {
      const t = thread({ messages: [msg({ role: 'user', createdAt: ago(2 * MIN) }), msg({ role, createdAt: ago(MIN) })] })
      expect(run_({ threads: [t] }).filter((a) => a.rule === 'settle-stalled')).toEqual([])
    }
  })

  it('preserves a cancelled question until the thread resumed, and protects an active subagent', () => {
    const cancelledUserInput = { text: 'Which?', askedAt: ago(4 * MIN), cancelledAt: ago(3 * MIN) }
    const t = thread({ messages: [msg({ id: 'last-user', role: 'user' })], runs: [{ ...run('completed'), requestedAt: ago(5 * MIN) }], cancelledUserInput })
    expect(run_({ threads: [t] })).toEqual([])
    t.runs[0]!.requestedAt = ago(2 * MIN)
    t.subagents = [{ status: 'running', childThreadId: null }]
    expect(run_({ threads: [t] })).toEqual([])
    t.subagents = []
    expect(run_({ threads: [t] })).toEqual([{ rule: 'settle-stalled', threadId: t.threadId, subject: `hand:${t.threadId}`, messageId: 'last-user', ordinal: 1 }])
  })

  it('does not settle a thread whose facts are the last good read of an environment that stopped answering (#1351)', () => {
    const t = thread({ messages: [msg({ id: 'last-user', role: 'user' })], runs: [{ ...run('completed'), requestedAt: ago(2 * MIN) }], environmentId: 'beta', lastGoodAt: ago(10 * MIN) })
    expect(run_({ threads: [t] })).toEqual([])
    delete t.lastGoodAt
    expect(run_({ threads: [t] }).map((a) => a.rule)).toEqual(['settle-stalled'])
  })

  it('waits a minute after the thread last changed, so a report that has the finished run but not yet its reply does not settle the thread', () => {
    const t = thread({ messages: [msg({ id: 'last-user', role: 'user', createdAt: ago(MIN) })], updatedAt: ago(5_000) })
    expect(run_({ threads: [t] }).filter((a) => a.rule === 'settle-stalled')).toEqual([])
    t.updatedAt = ago(61_000)
    expect(run_({ threads: [t] }).map((a) => a.rule)).toEqual(['settle-stalled'])
  })

  it.each(['/compact', '/clear', '/context', '  /compact  ', '/compact keep the plan'])('does not settle a thread whose newest user message is the slash command %j with no reply, and names the command (#3231)', (text) => {
    const t = thread({ messages: [msg({ id: 'last-user', role: 'user', text })], runs: [{ ...run('completed'), requestedAt: ago(2 * MIN) }], updatedAt: ago(5 * MIN) })
    const input = { rows: [], bound: new Map(), allThreads: new Map([[t.threadId, t]]), launches: [], automation: [], prs: [], issues: [], budgets: DEFAULT_BUDGETS, now: NOW }
    const explained = explainDue(input)
    expect(explained.actions.filter((a) => a.rule === 'settle-stalled')).toEqual([])
    const verdict = explained.decisions.find((d) => d.rule === 'settle-stalled' && d.threadId === t.threadId)
    expect(verdict?.verdict).toBe('skipped')
    expect(verdict?.reason).toContain(text.trim().split(/\s+/)[0])
  })

  it('still settles a thread whose newest user message only mentions a slash command mid-sentence (#3231)', () => {
    const t = thread({ messages: [msg({ id: 'last-user', role: 'user', text: 'please run /compact later' })], runs: [{ ...run('completed'), requestedAt: ago(2 * MIN) }] })
    expect(run_({ threads: [t] }).map((a) => a.rule)).toEqual(['settle-stalled'])
  })

  describe('an idle-compact message T3 writes (docketship#4257)', () => {
    const idleCompact = (t: ThreadFacts, over: Partial<MessageFacts> = {}): MessageFacts =>
      msg({ id: `idle-compact:${t.threadId}:run:thread:${t.threadId}:ordinal:7`, role: 'user', createdBy: 'agent', text: 'Compacting', ...over })

    it('does not settle a thread whose newest message is an idle-compact message, and names the case', () => {
      const t = thread({ runs: [{ ...run('completed'), requestedAt: ago(2 * MIN) }], updatedAt: ago(5 * MIN) })
      t.messages = [idleCompact(t)]
      const input = { rows: [], bound: new Map(), allThreads: new Map([[t.threadId, t]]), launches: [], automation: [], prs: [], issues: [], budgets: DEFAULT_BUDGETS, now: NOW }
      const explained = explainDue(input)
      expect(explained.actions.filter((a) => a.rule === 'settle-stalled')).toEqual([])
      const verdict = explained.decisions.find((d) => d.rule === 'settle-stalled' && d.threadId === t.threadId)
      expect(verdict?.verdict).toBe('skipped')
      expect(verdict?.reason).toContain('idle-compact')
    })

    it('still settles the thread when a message the user typed is newer than the idle-compact message', () => {
      const t = thread({ runs: [{ ...run('completed'), requestedAt: ago(2 * MIN) }], updatedAt: ago(5 * MIN) })
      t.messages = [idleCompact(t, { createdAt: ago(3 * MIN) }), msg({ id: 'typed', role: 'user', createdBy: 'user', text: 'are you there?', createdAt: ago(2 * MIN) })]
      expect(run_({ threads: [t] }).filter((a) => a.rule === 'settle-stalled')).toEqual([
        { rule: 'settle-stalled', threadId: t.threadId, subject: `hand:${t.threadId}`, messageId: 'typed', ordinal: 1 },
      ])
    })

    it('still does not settle a thread whose newest message is /compact the user typed (#3231)', () => {
      const t = thread({ messages: [msg({ id: 'typed-compact', role: 'user', createdBy: 'user', text: '/compact' })], runs: [{ ...run('completed'), requestedAt: ago(2 * MIN) }], updatedAt: ago(5 * MIN) })
      expect(run_({ threads: [t] }).filter((a) => a.rule === 'settle-stalled')).toEqual([])
    })
  })

  it('marks the story closed by an explicitly linked PR rather than treating its thread as unbound', () => {
    const t = thread({ messages: [msg({ id: 'last-user', role: 'user' })] })
    expect(run_({ threads: [t], bound: [[PR, [t]]], prs: [pr({ closes: [STORY] })], issues: [issueFacts('o/r', 1)] })).toEqual([
      { rule: 'settle-stalled', threadId: t.threadId, subject: STORY, messageId: 'last-user', ordinal: 1 },
    ])
  })
})

describe('settle-untyped (#978)', () => {
  it.each(['same', 'older'])('settles at the nudge deadline without another assistant message (nudge key %s)', (key) => {
    const latest = msg({ id: 'latest', createdAt: ago(3 * 60 * MIN) })
    const t = thread({ messages: [latest] })
    const input = { threads: [t], rows: [row(STORY, readyStory, ended(t, { kind: 'silent' }))], issues: [issueFacts('o/r', 1)] }
    const record = rec(t.threadId, 'nudge', { key: key === 'same' ? 'latest' : 'older', at: ago(2 * 60 * MIN - 1), status: 'sent' })
    expect(run_({ ...input, automation: [record] })).toEqual([])
    expect(run_({ ...input, automation: [{ ...record, at: ago(2 * 60 * MIN) }] })).toEqual([{ rule: 'settle-untyped', threadId: t.threadId, subject: STORY }])
  })

  it('does not settle an untyped reply until two hours after that reply', () => {
    const t = thread({ messages: [msg({ id: 'reply', createdAt: ago(119 * MIN) })] })
    const input = { threads: [t], rows: [row(STORY, readyStory, ended(t, { kind: 'silent' }))], issues: [issueFacts('o/r', 1)], automation: [rec(t.threadId, 'nudge', { key: 'previous', at: ago(180 * MIN), status: 'sent' })] }
    expect(run_(input)).toEqual([])
    t.messages[0]!.createdAt = ago(120 * MIN)
    expect(run_(input)).toEqual([{ rule: 'settle-untyped', threadId: t.threadId, subject: STORY }])
  })

  it('does not settle with a pending wake, user input, open tool, or live run', () => {
    const t = thread({ messages: [msg({ id: 'latest', createdAt: ago(180 * MIN) })] })
    const record = rec(t.threadId, 'nudge', { key: 'latest', at: ago(120 * MIN), status: 'sent' })
    const input = { threads: [t], rows: [row(STORY, readyStory, ended(t, { kind: 'silent' }))], issues: [issueFacts('o/r', 1)], automation: [record] }
    expect(run_({ ...input, automation: [record, rec(t.threadId, 'wake', { at: ago(MIN), status: 'pending' })] })).toEqual([])
    t.openUserInput = 'Choose?'
    expect(run_(input)).toEqual([])
    t.openUserInput = null
    t.openTool = { name: 'request_secret', since: ago(MIN) }
    expect(run_(input)).toEqual([])
    t.openTool = null
    t.runs.push(run('running', 2))
    expect(run_(input)).toEqual([])
  })

  it('does not use a sent nudge before James replied to justify settling after a later dropped nudge', () => {
    const t = thread({ messages: [msg({ role: 'user', createdAt: ago(2 * MIN) }), msg({ id: 'reply', createdAt: NOW.toISOString() })] })
    const automation = [rec(t.threadId, 'nudge', { key: 'old', at: ago(5 * MIN), status: 'sent' }), rec(t.threadId, 'nudge', { key: 'new', at: ago(MIN), status: 'dropped' })]
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, ended(t, { kind: 'silent' }))], issues: [issueFacts('o/r', 1)], automation })).toEqual([])
  })

  // docketship#4416: a nudge that never reached the thread (ending nudges off, or its sends spent) settles the story at the idle deadline, as #1652 does for threads no nudge can reach.
  it('settles an untyped story at the idle deadline when the nudge on its newest reply was dropped', () => {
    const at = (minutes: number) => thread({ messages: [msg({ id: 'latest', createdAt: ago(minutes * MIN) })] })
    const input = (t: ReturnType<typeof thread>) => ({ threads: [t], rows: [row(STORY, readyStory, ended(t, { kind: 'silent' }))], issues: [issueFacts('o/r', 1)] })
    const old = at(120)
    expect(run_({ ...input(old), automation: [rec(old.threadId, 'nudge', { key: 'latest', at: ago(119 * MIN), status: 'dropped' })] })).toEqual([{ rule: 'settle-untyped', threadId: old.threadId, subject: STORY }])
    const young = at(119)
    expect(run_({ ...input(young), automation: [rec(young.threadId, 'nudge', { key: 'latest', at: ago(118 * MIN), status: 'dropped' })] })).toEqual([])
  })

  it('starts the deadline at the successful retry, not the earlier failed send', () => {
    const t = thread({ messages: [msg({ id: 'latest', createdAt: ago(300 * MIN) })] })
    const input = { threads: [t], rows: [row(STORY, readyStory, ended(t, { kind: 'silent' }))], issues: [issueFacts('o/r', 1)] }
    const record = rec(t.threadId, 'nudge', { key: 'latest', at: ago(240 * MIN), attemptedAt: ago(119 * MIN), status: 'sent' })
    expect(run_({ ...input, automation: [record] })).toEqual([])
    expect(run_({ ...input, automation: [{ ...record, attemptedAt: ago(120 * MIN) }] })).toEqual([{ rule: 'settle-untyped', threadId: t.threadId, subject: STORY }])
  })
})

describe('settle-untyped on a parked story and on a spent PR row (#1652)', () => {
  const parkedIssue = issueFacts('o/r', 1, { labels: ['needs-decision'], parked: ['Grant ci-deploy ecs:DescribeServices, then run pulumi up on prod.'] })
  const parkedEnding: Ending = { kind: 'question', text: 'Grant ci-deploy ecs:DescribeServices', parked: true }

  it('settles a parked story whose thread ended on prose two hours after that reply, with no nudge sent', () => {
    const t = thread({ messages: [msg({ id: 'reply', createdAt: ago(119 * MIN) })] })
    const input = { threads: [t], rows: [row(STORY, readyStory, ended(t, parkedEnding))], issues: [parkedIssue] }
    expect(run_(input)).toEqual([])
    t.messages[0]!.createdAt = ago(120 * MIN)
    expect(run_(input)).toEqual([{ rule: 'settle-untyped', threadId: t.threadId, subject: STORY }])
  })

  it('does not settle a parked story while a question is pending, a tool is open, a run is live, or the settle already ran', () => {
    const t = thread({ messages: [msg({ id: 'reply', createdAt: ago(180 * MIN) })] })
    const input = { threads: [t], rows: [row(STORY, readyStory, ended(t, parkedEnding))], issues: [parkedIssue] }
    t.openUserInput = 'Grant?'
    expect(run_(input)).toEqual([])
    t.openUserInput = null
    t.openTool = { name: 'request_secret', since: ago(MIN) }
    expect(run_(input)).toEqual([])
    t.openTool = null
    t.runs.push(run('running', 2))
    expect(run_(input)).toEqual([])
    t.runs.pop()
    expect(run_({ ...input, automation: [rec(t.threadId, 'settle-untyped', { at: ago(MIN) })] })).toEqual([])
  })

  it('sends no nudge to a parked story whose thread ended on prose', () => {
    const t = thread({ messages: [msg({ id: 'reply', createdAt: ago(10 * MIN) })] })
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, ended(t, parkedEnding))], issues: [parkedIssue] })).toEqual([])
  })

  it('settles a PR row whose thread reached the nudge cap at the nudge deadline', () => {
    const t = thread({ messages: [msg({ id: 'reply', createdAt: ago(300 * MIN) })] })
    const nudge = rec(t.threadId, 'nudge', { key: 'reply', at: ago(119 * MIN), status: 'sent' })
    const input = { threads: [t], rows: [row(PR, { kind: 'red', why: ['checks'] }, ended(t, { kind: 'missing' }))], prs: [pr({ checks: 'failure' })] }
    expect(run_({ ...input, automation: [nudge] })).toEqual([])
    expect(run_({ ...input, automation: [{ ...nudge, at: ago(120 * MIN) }] })).toEqual([{ rule: 'settle-untyped', threadId: t.threadId, subject: PR }])
  })

  it('names the idle deadline when a PR row is spent but the deadline has not passed', () => {
    const t = thread({ messages: [msg({ id: 'reply', createdAt: ago(10 * MIN) })] })
    const out = explainDue({
      rows: [row(PR, { kind: 'red', why: ['checks'] }, ended(t, { kind: 'missing' }))],
      bound: new Map([[PR, [t]]]),
      allThreads: new Map([[t.threadId, t]]),
      launches: [],
      automation: [rec(t.threadId, 'nudge', { key: 'reply', at: ago(5 * MIN), status: 'sent' })],
      prs: [pr({ checks: 'failure' })],
      issues: [],
      budgets: DEFAULT_BUDGETS,
      now: NOW,
    })
    expect(out.decisions).toContainEqual(expect.objectContaining({ rule: 'settle-untyped', verdict: 'skipped', reason: expect.stringContaining('the nudge deadline is') }))
  })
})

// docketship#4615: an epic thread that ends WAITING ON #children gets the settle-blocked marker unless a real child problem stands; a missing ## Stories heading is not one.
describe('settle-blocked on an epic children wait', () => {
  const childrenWait = (t: ThreadFacts): Work => ended(t, { kind: 'waiting-on', pr: null, text: 'WAITING ON #children', wait: { kind: 'children' } })
  const epicWith = (problems: string[]): IssueFacts => issueFacts('o/r', 1, { kind: 'epic', key: 'epic:o/r#1', children: [{ ref: 'o/r#2', state: 'open' }], epicChildren: { problems } })
  const epicRow = (t: ThreadFacts): Row => ({ ...row('epic:o/r#1' as SubjectKey, readyStory, childrenWait(t)), kind: 'epic' })

  it('pushes settle-blocked when the only child problem is a missing ## Stories heading', () => {
    const t = thread()
    expect(run_({ threads: [t], rows: [epicRow(t)], issues: [epicWith([NO_STORIES_HEADING])] })).toEqual([{ rule: 'settle-blocked', threadId: t.threadId, subject: 'epic:o/r#1' }])
  })

  it('still skips an epic with a real child problem', () => {
    const t = thread()
    expect(run_({ threads: [t], rows: [epicRow(t)], issues: [epicWith(['unfiled story: write the docs'])] })).toEqual([])
  })
})

describe('settle-on-done', () => {  it('is due when facts are closed and work ended, not draining', () => {
    const t = thread()
    const out = run_({ threads: [t], rows: [row(STORY, closedStory, ended(t, { kind: 'claims-done' }))] })
    expect(out).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
  })

  it('settles a closed story whose unseen thread ends on a question or a cancelled question, since the story closed under it', () => {
    for (const ending of [{ kind: 'question', text: 'q?' }, { kind: 'question-cancelled', text: 'q?' }] as const) {
      const t = thread()
      const work_: Work = { ...ended(t, ending), unseen: true } as Work
      expect(run_({ threads: [t], rows: [row(STORY, closedStory, work_)] })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
    }
  })

  it('settles a closed epic whose unseen thread ends WAITING ON JAMES', () => {
    const t = thread()
    const work_: Work = { ...ended(t, { kind: 'waiting-on', pr: null, text: 'x', wait: { kind: 'james' } }), unseen: true } as Work
    expect(run_({ threads: [t], rows: [row('epic:o/r#1' as SubjectKey, closedStory, work_)] })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: 'epic:o/r#1' }])
  })

  it('still waits for James to open a closed story\'s unseen thread that ended silent (#550)', () => {
    const t = thread()
    const work_: Work = { ...ended(t, { kind: 'silent' }), unseen: true } as Work
    expect(run_({ threads: [t], rows: [row(STORY, closedStory, work_)] })).toEqual([])
  })

  it("settles a closed story's claims-done thread whether or not James opened it (docketship#1688)", () => {
    const t = thread()
    const work_: Work = { ...ended(t, { kind: 'claims-done' }), unseen: true } as Work
    expect(run_({ threads: [t], rows: [row(STORY, closedStory, work_)] })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
  })

  describe("a dk. thread with no launch in this bridge's ledger (docketship#1688)", () => {
    const dk = (subject: SubjectKey): ThreadFacts => thread({ threadId: threadIdFor(subject, 'u1') })
    const inReview: Facts = { kind: 'in-review', prs: [{ repo: 'o/r', number: 12, url: 'https://github.com/o/r/pull/12' }] }
    const startLaunch = (t: ThreadFacts): LaunchRecord => ({
      threadId: t.threadId, subjectKey: STORY, kind: 'start', commandId: null, attempts: 1, branch: null, createdAt: ago(30 * MIN), attemptedAt: ago(30 * MIN),
      sentAt: null, step: 'worktree', errorCode: null, errorText: null, dismissedAt: null,
    })

    it("settles on a handoff from the dk. id alone, and still settles once the other bridge's launch reaches DueInput.launches", () => {
      const t = dk(STORY)
      const input = { threads: [t], rows: [row(STORY, inReview, ended(t, { kind: 'claims-done' }))] }
      expect(run_(input)).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
      expect(run_({ ...input, launches: [startLaunch(t)] })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
    })

    it('settles when its subject issue is closed, though the row it sits on is not', () => {
      const t = dk(STORY)
      const red: Facts = { kind: 'red', why: ['checks'] }
      const input = { threads: [t], rows: [row(PR, red, ended(t, { kind: 'claims-done' }))] }
      expect(run_({ ...input, issues: [issueFacts('o/r', 1)] })).toEqual([])
      expect(run_({ ...input, issues: [issueFacts('o/r', 1, { state: 'closed' })] })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: PR }])
    })

    it('leaves a thread that ends waiting on James open when its subject issue is closed', () => {
      const t = dk(STORY)
      const waiting = ended(t, { kind: 'waiting-on', pr: null, text: 'x', wait: { kind: 'james' } })
      expect(run_({ threads: [t], rows: [row(PR, { kind: 'red', why: ['checks'] }, waiting)], issues: [issueFacts('o/r', 1, { state: 'closed' })] })).toEqual([])
    })
  })

  describe('a story thread that ends with the settle block while the story is open and has no open PR (docketship#1688)', () => {
    it('settles, whether or not James opened the thread', () => {
      const t = thread()
      const work_: Work = { ...ended(t, { kind: 'claims-done' }), unseen: true } as Work
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, work_)] })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
    })

    it('does not settle while the thread drains', () => {
      const t = thread()
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, ended(t, { kind: 'claims-done' }, true))] })).toEqual([])
    })

    it('does not settle a thread that ends with a question or WAITING ON JAMES', () => {
      const t = thread()
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, ended(t, { kind: 'question', text: 'q?' }))] })).toEqual([])
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, ended(t, { kind: 'waiting-on', pr: null, text: 'x', wait: { kind: 'james' } }))] })).toEqual([])
    })

    it('does not settle while an open PR closes the story and no launch says it was a handoff', () => {
      const t = thread()
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, ended(t, { kind: 'claims-done' }))], prs: [pr({ closes: [STORY] })] })).toEqual([])
    })

    // docketship#4335: a done claim on a story whose facts are needs-owner and whose open PR closes it hid the owner question behind "Says done" (prediction#2757).
    it('settles a done claim while the story is needs-owner and an open PR closes it', () => {
      const t = thread()
      const needsOwner: Facts = { kind: 'needs-owner', need: 'answer', detail: 'Owner-only: pr-review. Review the PR?' }
      expect(run_({ threads: [t], rows: [row(STORY, needsOwner, ended(t, { kind: 'claims-done' }))], prs: [pr({ closes: [STORY] })] })).toMatchObject([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
    })

    it('leaves a done claim on a needs-owner story with no open PR to the no-PR rule, and a ready story with an open PR unsettled', () => {
      const t = thread()
      const needsOwner: Facts = { kind: 'needs-owner', need: 'answer', detail: 'Owner-only: pr-review. Review the PR?' }
      expect(run_({ threads: [t], rows: [row(STORY, needsOwner, ended(t, { kind: 'claims-done' }))], prs: [pr({ closes: [] })] })).toMatchObject([{ rule: 'settle-on-done' }])
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, ended(t, { kind: 'claims-done' }))], prs: [pr({ closes: [STORY] })] })).toEqual([])
    })

    it('words the skip reason for every case the rule covers', () => {
      const t = thread()
      const decisions = explainDue({ rows: [row(STORY, readyStory, ended(t, { kind: 'question', text: 'q?' }))], bound: new Map(), allThreads: new Map([[t.threadId, t]]), launches: [], automation: [], prs: [], issues: [], budgets: DEFAULT_BUDGETS, now: NOW }).decisions
      expect(decisions.find((d) => d.rule === 'settle-on-done')?.reason).toBe(
        'ending is question; not a done claim on a story with no open PR, on a closed story, a finished cleanup, or a PR handoff',
      )
    })
  })

  describe('a dk. thread whose subject has no row (docketship#1698)', () => {
    const dk = (messages: MessageFacts[], over: Partial<ThreadFacts> = {}): ThreadFacts => thread({ threadId: threadIdFor(STORY, 'u1'), messages, ...over })
    const settleBlock = 'Done.\n\n____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________'

    it('settles when the settle block is its newest assistant message and its run is terminal', () => {
      const t = dk([msg({ text: settleBlock })])
      expect(run_({ threads: [t] })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
    })

    // The promote brief ends with the settle block and relies on this: a lesson's subject has no derived row.
    it("settles a lesson's promote thread (docketship#4855)", () => {
      const t = thread({ threadId: threadIdFor('lesson:L-1', 'u1'), messages: [msg({ text: settleBlock })] })
      expect(run_({ threads: [t] })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: 'lesson:L-1' }])
    })

    it('settles once per done claim (docketship#4321)', () => {
      const t = dk([msg({ text: settleBlock, createdAt: ago(MIN) })])
      expect(run_({ threads: [t], automation: [rec(t.threadId, 'settle-on-done', { at: ago(MIN / 2) })] })).toEqual([])
      expect(run_({ threads: [t], automation: [rec(t.threadId, 'settle-on-done', { at: ago(2 * MIN) })] })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: expect.any(String), claim: t.messages[0]?.id }])
    })

    it('leaves a thread that ends with a question or WAITING ON JAMES open', () => {
      expect(run_({ threads: [dk([msg({ text: 'Which one should Claude build?' })])] })).toEqual([])
      expect(run_({ threads: [dk([msg({ text: 'WAITING ON JAMES: add the secret (Claude has no admin access)' })])] })).toEqual([])
    })

    it('leaves a thread open while its run is live, draining or has an open subagent', () => {
      const text = settleBlock
      expect(run_({ threads: [dk([msg({ text })], { runs: [run('running')] })] })).toEqual([])
      expect(run_({ threads: [dk([msg({ text })], { runs: [run('waiting')] })] })).toEqual([])
      expect(run_({ threads: [dk([msg({ text })], { subagents: [{ status: 'running', childThreadId: 'child' }] })] })).toEqual([])
    })

    it('leaves a settled thread and a thread that James messaged after the block', () => {
      const settleOnDone = (threads: ThreadFacts[]): AutomationAction[] => run_({ threads }).filter((a) => a.rule === 'settle-on-done')
      expect(settleOnDone([dk([msg({ text: settleBlock })], { settledAt: ago(MIN) })])).toEqual([])
      expect(settleOnDone([dk([msg({ text: settleBlock, createdAt: ago(5 * MIN) }), msg({ role: 'user', createdAt: ago(MIN) })])])).toEqual([])
    })

    it('leaves a thread to its row when the subject has one', () => {
      const t = dk([msg({ text: settleBlock })])
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, working(t))] })).toEqual([])
    })

    it('does not settle a thread with no dk. prefix', () => {
      expect(run_({ threads: [thread({ messages: [msg({ text: settleBlock })] })] })).toEqual([])
    })
  })

  it('settles a merged PR row too', () => {
    const t = thread()
    const out = run_({ threads: [t], rows: [row(PR, { kind: 'closed', how: 'merged' }, ended(t, { kind: 'question', text: 'q?' }))] })
    expect(out).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: PR }])
  })

  it('is not due while draining', () => {
    const t = thread()
    expect(run_({ threads: [t], rows: [row(STORY, closedStory, ended(t, { kind: 'claims-done' }, true))] })).toEqual([])
  })

  it('is not due when facts are not closed and the thread does not claim done', () => {
    const t = thread()
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, ended(t, { kind: 'question', text: 'q?' }))] })).toEqual([])
  })

  it('is not due while the thread is still working', () => {
    const t = thread()
    expect(run_({ threads: [t], rows: [row(STORY, closedStory, working(t))] })).toEqual([])
  })

  describe('a cleanup thread (docketship#838)', () => {
    const cleanupLaunch = (t: ThreadFacts, covers: SubjectKey[]): LaunchRecord => ({
      threadId: t.threadId, subjectKey: covers[0]!, kind: 'cleanup', commandId: 'c', attempts: 1, branch: 'cleanup/records', createdAt: ago(30 * MIN), attemptedAt: ago(30 * MIN),
      sentAt: ago(30 * MIN), step: 'thread', errorCode: null, errorText: null, dismissedAt: null, autostart: true, covers,
    })
    const OTHER: SubjectKey = 'story:o/r#2'

    it('is settled once when it ends claiming done, though its stories stay open and nobody opened it', () => {
      const t = thread()
      const work_: Work = { ...ended(t, { kind: 'claims-done' }), unseen: true } as Work
      const out = run_({ threads: [t], launches: [cleanupLaunch(t, [STORY, OTHER])], rows: [row(STORY, readyStory, work_), row(OTHER, readyStory, work_)] })
      expect(out).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
    })

    it('is not settled while it drains or keeps working', () => {
      const t = thread()
      const launches = [cleanupLaunch(t, [STORY])]
      expect(run_({ threads: [t], launches, rows: [row(STORY, readyStory, ended(t, { kind: 'claims-done' }, true))] })).toEqual([])
      expect(run_({ threads: [t], launches, rows: [row(STORY, readyStory, working(t))] })).toEqual([])
    })
  })

  describe('the post-PR handoff (docketship#888)', () => {
    const launchOf = (t: ThreadFacts, kind: LaunchRecord['kind'], subjectKey: SubjectKey): LaunchRecord => ({
      threadId: t.threadId, subjectKey, kind, commandId: 'c', attempts: 1, branch: 'b', createdAt: ago(30 * MIN), attemptedAt: ago(30 * MIN),
      sentAt: ago(30 * MIN), step: 'thread', errorCode: null, errorText: null, dismissedAt: null,
    })
    const inReview: Facts = { kind: 'in-review', prs: [{ repo: 'o/r', number: 12, url: 'https://github.com/o/r/pull/12' }] }
    const unseenEnd = (t: ThreadFacts): Work => ({ ...ended(t, { kind: 'claims-done' }), unseen: true }) as Work

    it('settles a story build thread that ends with the settle block while its PR is open', () => {
      const t = thread()
      const out = run_({ threads: [t], launches: [launchOf(t, 'start', STORY)], rows: [row(STORY, inReview, unseenEnd(t))] })
      expect(out).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
    })

    it('settles a story thread that claims done before any PR is open (docketship#1688)', () => {
      const t = thread()
      expect(run_({ threads: [t], launches: [launchOf(t, 'start', STORY)], rows: [row(STORY, readyStory, ended(t, { kind: 'claims-done' }))] })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
    })

    it('does not settle an open-PR story thread that ends waiting on checks', () => {
      const t = thread()
      const waiting = ended(t, { kind: 'waiting-on', pr: null, text: 'x', wait: { kind: 'james' } })
      expect(run_({ threads: [t], launches: [launchOf(t, 'start', STORY)], rows: [row(STORY, inReview, waiting)] })).toEqual([])
    })

    it('settles an in-review story thread launched as an answer, unblock or resume that ends with the settle block', () => {
      for (const kind of ['answer', 'unblock', 'resume', 'thread'] as const) {
        const t = thread()
        const out = run_({ threads: [t], launches: [launchOf(t, kind as LaunchRecord['kind'], STORY)], rows: [row(STORY, inReview, unseenEnd(t))] })
        expect(out).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
      }
    })

    it('settles an in-review story thread whose dk. id names the story, with no launch record', () => {
      const t = thread({ threadId: threadIdFor(STORY, 'u2') })
      expect(run_({ threads: [t], rows: [row(STORY, inReview, unseenEnd(t))] })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
    })

    it('settles a done claim written after the thread was last settled, and not the claim it already settled (docketship#4321)', () => {
      const claim = msg({ role: 'assistant', text: 'PR is open.\nYOU CAN SETTLE THIS ISSUE NOW.', createdAt: ago(5 * MIN) })
      const t = thread({ threadId: threadIdFor(STORY, 'u3'), messages: [claim] })
      const input = { threads: [t], rows: [row(STORY, inReview, unseenEnd(t))] }
      // A /goal turn woke the settled thread, and it ended with a second claim after the settle record.
      expect(run_({ ...input, automation: [rec(t.threadId, 'settle-on-done', { at: ago(6 * MIN) })] })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY, claim: claim.id }])
      expect(run_({ ...input, automation: [rec(t.threadId, 'settle-on-done', { at: ago(4 * MIN) })] })).toEqual([])
    })

    it('sends no /goal for a done claim it has settled, before T3 shows the thread settled (docketship#4321)', () => {
      const t = thread({ threadId: threadIdFor(STORY, 'u4'), messages: [msg({ role: 'assistant', text: 'PR is open.\nGOAL: PR #12 merges\nYOU CAN SETTLE THIS ISSUE NOW.', createdAt: ago(MIN) })] })
      const rows = [row(STORY, inReview, unseenEnd(t))]
      expect(run_({ threads: [t], rows })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
      // The next tick: the settle record is written, and the snapshot still shows the thread ended and unsettled.
      expect(run_({ threads: [t], rows, automation: [rec(t.threadId, 'settle-on-done', { at: ago(MIN / 2) })] })).toEqual([])
    })

    it('does not settle an in-review story thread whose launch names another story', () => {
      const t = thread()
      expect(run_({ threads: [t], launches: [launchOf(t, 'answer', 'story:o/r#2')], rows: [row(STORY, inReview, unseenEnd(t))] })).toEqual([])
    })

    it('settles a Fix thread that ends with the settle block, whatever the PR row reads', () => {
      const t = thread()
      const red: Facts = { kind: 'red', why: ['checks'] }
      const out = run_({ threads: [t], launches: [launchOf(t, 'fix', PR)], rows: [row(PR, red, unseenEnd(t))] })
      expect(out).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: PR }])
    })

    // 2026-11-28: 13 prediction PRs showed James a "Says done" card because the hub's MoSCoW review thread (launch kind `review`) ended with the settle block and only a Fix thread settled on it.
    it('settles a review thread that ends with the settle block on a PR row with no review hold', () => {
      const t = thread()
      const auto: Facts = { kind: 'auto', mergesAt: ago(-MIN) }
      const out = run_({ threads: [t], launches: [launchOf(t, 'review', PR)], rows: [row(PR, auto, unseenEnd(t))] })
      expect(out).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: PR }])
    })

    it('leaves a review thread unsettled on a PR row that holds for review, so the owner marks it reviewed', () => {
      const t = thread()
      const held: Facts = { kind: 'needs-review', holds: ['touches infra/**'] }
      expect(run_({ threads: [t], launches: [launchOf(t, 'review', PR)], rows: [row(PR, held, unseenEnd(t))] })).toEqual([])
    })

    it('settles a non-review dk. thread that claims done on a held PR row after the owner already replied, so Keep-it-held replies do not loop', () => {
      const t = thread({
        threadId: threadIdFor(PR, 'loop1'),
        messages: [
          msg({ id: 'a1', role: 'assistant', text: 'Keep it held?\nYOU CAN SETTLE THIS ISSUE NOW.', createdAt: ago(10 * MIN) }),
          msg({ id: 'u1', role: 'user', createdBy: 'user', text: 'Keep it held', createdAt: ago(5 * MIN) }),
          msg({ id: 'a2', role: 'assistant', text: 'Keeping it held.\nYOU CAN SETTLE THIS ISSUE NOW.', createdAt: ago(2 * MIN) }),
        ],
      })
      const held: Facts = { kind: 'needs-review', holds: ['needs-review label', 'blocked by o/r#2'] }
      expect(run_({ threads: [t], rows: [row(PR, held, ended(t, { kind: 'claims-done' }))] })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: PR }])
    })

    it('settles a dk. thread that claims done on an epic row', () => {
      const epicKey = 'epic:o/r#80'
      const t = thread({ threadId: threadIdFor(epicKey, 'ep1') })
      const epicRow: Row = { ...row(epicKey, { kind: 'ready' }, ended(t, { kind: 'claims-done' })), kind: 'epic' }
      expect(run_({ threads: [t], rows: [epicRow] })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: epicKey }])
    })

    it('sends a fix nudge automatically when a PR thread ended waiting on the owner and checks are red, up to nudgeCap, and skips process-only checks', () => {
      const t = thread({ messages: [msg({ id: 'a1', role: 'assistant', text: 'WAITING ON OWNER: merge PR #7', createdAt: ago(10 * MIN) })] })
      const ask = ended(t, { kind: 'waiting-on', pr: null, wait: { kind: 'james' }, text: 'press Mark reviewed, then Merge' })
      const redChecks: Facts = { kind: 'red', why: ['checks'], failing: [{ name: 'test', line: null }] }
      const snap = pr({ checks: 'failure', failingChecks: [{ name: 'test', signature: 'failure' }] })
      const out = run_({ threads: [t], prs: [snap], rows: [row(PR, redChecks, ask)] })
      expect(out).toHaveLength(1)
      expect(out[0]).toMatchObject({ rule: 'nudge', threadId: t.threadId, subject: PR, count: 1 })
      expect((out[0] as { text?: string }).text).toContain('The PR has red checks (test).')
      expect((out[0] as { text?: string }).text).toContain('Fix the red checks.')
      // Process-only checks (hygiene, moscow-review) are not auto-nudged because the thread cannot clear them.
      const processSnap = pr({ checks: 'failure', failingChecks: [{ name: 'moscow-review', signature: 'failure' }] })
      const processRed: Facts = { kind: 'red', why: ['checks'], failing: [{ name: 'moscow-review', line: null }] }
      expect(run_({ threads: [t], prs: [processSnap], rows: [row(PR, processRed, ask)] })).toEqual([])
      // Respects nudgeCap: once spent, no further fix nudge goes out.
      const spent = [
        rec(t.threadId, 'nudge', { key: 'a0', value: 'old1' }),
        rec(t.threadId, 'nudge', { key: 'a0b', value: 'old2' }),
      ]
      expect(due({ rows: [row(PR, redChecks, ask)], bound: new Map(), allThreads: new Map([[t.threadId, t]]), launches: [], automation: spent, prs: [snap], issues: [], budgets: { ...DEFAULT_BUDGETS, nudgeCap: 2 }, now: NOW })).toEqual([])
    })

    it('sends a settled build thread no wake when its PR checks change', () => {
      const t = thread()
      const settled = thread({ settledAt: ago(MIN) })
      const idle = row(STORY, inReview, null)
      expect(run_({ threads: [t, settled], launches: [launchOf(settled, 'start', STORY)], rows: [idle], prs: [pr({ closes: [STORY], checks: 'success' })] })).toEqual([])
    })
  })

  it('is not due once a settle-on-done record exists for the thread', () => {
    const t = thread()
    const out = run_({
      threads: [t],
      rows: [row(STORY, closedStory, ended(t, { kind: 'claims-done' }))],
      automation: [rec(t.threadId, 'settle-on-done')],
    })
    expect(out).toEqual([])
  })

  it('ignores a settle-on-done record for another thread', () => {
    const t = thread()
    const out = run_({
      threads: [t],
      rows: [row(STORY, closedStory, ended(t, { kind: 'claims-done' }))],
      automation: [rec('other', 'settle-on-done')],
    })
    expect(out).toHaveLength(1)
  })

  it('is not due for an idle row', () => {
    expect(run_({ rows: [row(STORY, closedStory, null)] })).toEqual([])
  })
})

describe('the verify gate on settle-on-done (docketship#4089)', () => {
  const VERIFY = { cmd: 'pnpm typecheck', timeoutMs: 10 * MIN }
  const policy = (verify: RepoPolicy['verify']): PolicySnapshot => ({ repos: { 'o/r': { ...DEFAULT_REPO_POLICY, ...(verify === undefined ? {} : { verify }) } } })
  const settleBlock = 'Done.\n\n____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________'
  const doneThread = (id = 'claim-1'): ThreadFacts => thread({ branch: 'story/x', messages: [msg({ id, text: settleBlock })] })
  const base = (t: ThreadFacts, automation: AutomationRecord[] = [], withVerify: RepoPolicy['verify'] | null = VERIFY) => ({ threads: [t], rows: [row(STORY, readyStory, ended(t, { kind: 'claims-done' }))], automation, policy: policy(withVerify ?? undefined) })
  const gate = (t: ThreadFacts, claim: string, value: string): AutomationRecord => rec(t.threadId, 'verify-gate', { key: claim, value })

  it('asks for a verify run, not a settle, on the first done claim of a repo that sets verify', () => {
    const t = doneThread()
    expect(run_(base(t))).toEqual([{ rule: 'verify-gate', threadId: t.threadId, subject: STORY, claim: 'claim-1', repo: 'o/r', branch: 'story/x', cmd: 'pnpm typecheck', timeoutMs: 10 * MIN, attempt: 1, previousSha: null }])
  })

  it('settles exactly as before for a repo with no verify key', () => {
    const t = doneThread()
    expect(run_(base(t, [], null))).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, ended(t, { kind: 'claims-done' }))] })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
  })

  it('settles once the run passed for this claim', () => {
    const t = doneThread()
    expect(run_(base(t, [gate(t, 'claim-1', 'passed:abc')]))).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
  })

  it('sends the first failure back once, and does not settle', () => {
    const t = doneThread()
    const out = run_(base(t, [gate(t, 'claim-1', 'sent-back:abc\nerror TS2345')]))
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ rule: 'verify-feedback', threadId: t.threadId, subject: STORY, claim: 'claim-1' })
    expect((out[0] as { text: string }).text).toContain('error TS2345')
    expect(run_(base(t, [gate(t, 'claim-1', 'sent-back:abc\nerror TS2345'), rec(t.threadId, 'verify-feedback', { key: 'claim-1' })]))).toEqual([])
  })

  it('runs the second attempt at the next claim, carrying the first head sha', () => {
    const t = doneThread('claim-2')
    const out = run_(base(t, [gate(t, 'claim-1', 'sent-back:abc\nerror'), rec(t.threadId, 'verify-feedback', { key: 'claim-1' })]))
    expect(out).toEqual([{ rule: 'verify-gate', threadId: t.threadId, subject: STORY, claim: 'claim-2', repo: 'o/r', branch: 'story/x', cmd: 'pnpm typecheck', timeoutMs: 10 * MIN, attempt: 2, previousSha: 'abc' }])
  })

  it('does not settle after a second failure or a run that never happened', () => {
    const t = doneThread()
    expect(run_(base(t, [gate(t, 'claim-1', 'failed:def\nboom')]))).toEqual([])
    expect(run_(base(t, [gate(t, 'claim-1', 'not-run:agent-offline')]))).toEqual([])
  })

  it('expires a run past its deadline', () => {
    const t = doneThread()
    const past = new Date(NOW.getTime() - MIN).toISOString()
    const out = run_(base(t, [gate(t, 'claim-1', `running:1:${past}`)]))
    expect(out).toMatchObject([{ rule: 'verify-gate', threadId: t.threadId, expire: true, attempt: 1 }])
  })

  it('leaves a closed story, whose done claim settles as before, unchecked', () => {
    const t = doneThread()
    expect(run_({ threads: [t], rows: [row(STORY, closedStory, ended(t, { kind: 'claims-done' }))], policy: policy(VERIFY) })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
  })

  it('checks a thread with no worktree as not-run', () => {
    const t = thread({ branch: null, messages: [msg({ id: 'claim-1', text: settleBlock })] })
    expect(run_(base(t))).toMatchObject([{ rule: 'verify-gate', threadId: t.threadId, branch: null }])
  })

  // docketship#4195: a Fix thread's settle block on a PR row gets the same gate as a story build thread.
  describe('a Fix thread on a PR row (docketship#4195)', () => {
    const fixLaunch = (t: ThreadFacts): LaunchRecord => ({
      threadId: t.threadId, subjectKey: PR, kind: 'fix', commandId: 'c', attempts: 1, branch: 'story/x', createdAt: ago(30 * MIN), attemptedAt: ago(30 * MIN),
      sentAt: ago(30 * MIN), step: 'thread', errorCode: null, errorText: null, dismissedAt: null,
    })
    const prBase = (t: ThreadFacts, automation: AutomationRecord[] = [], withVerify: RepoPolicy['verify'] | null = VERIFY) => ({ threads: [t], launches: [fixLaunch(t)], rows: [row(PR, readyStory, ended(t, { kind: 'claims-done' }))], automation, policy: policy(withVerify ?? undefined) })

    it('asks for a verify run, not a settle, on the first done claim of a repo that sets verify', () => {
      const t = doneThread()
      expect(run_(prBase(t))).toEqual([{ rule: 'verify-gate', threadId: t.threadId, subject: PR, claim: 'claim-1', repo: 'o/r', branch: 'story/x', cmd: 'pnpm typecheck', timeoutMs: 10 * MIN, attempt: 1, previousSha: null }])
    })

    it('settles once the run passed for this claim', () => {
      const t = doneThread()
      expect(run_(prBase(t, [gate(t, 'claim-1', 'passed:abc')]))).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: PR }])
    })

    it('does not settle after a second failure', () => {
      const t = doneThread()
      expect(run_(prBase(t, [gate(t, 'claim-1', 'failed:def\nboom')]))).toEqual([])
    })

    it('settles as today for a repo with no verify key', () => {
      const t = doneThread()
      expect(run_(prBase(t, [], null))).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: PR }])
    })
  })
})

describe('settle-superseded', () => {
  const older = () => thread({ threadId: threadIdFor(STORY, 'old'), createdAt: ago(60 * MIN), runs: [run('completed'), run('failed', 2)] })
  const newer = () => thread({ threadId: threadIdFor(STORY, 'new'), createdAt: ago(10 * MIN), runs: [run('running')], messages: [msg()] })

  it('is due for an older dk. thread with terminal runs when a newer dk. thread is current', () => {
    const o = older()
    const n = newer()
    const out = run_({ threads: [o, n], bound: [[STORY, [n, o]]], rows: [row(STORY, readyStory, working(n))] })
    expect(out).toEqual([{ rule: 'settle-superseded', threadId: o.threadId, subject: STORY }])
  })

  it('is not due while any run of the older thread is active or waiting', () => {
    for (const status of ['running', 'queued', 'starting', 'preparing', 'waiting'] as const) {
      const o = thread({ threadId: threadIdFor(STORY, 'old'), createdAt: ago(60 * MIN), runs: [run('completed'), run(status, 2)] })
      const n = newer()
      expect(run_({ threads: [o, n], bound: [[STORY, [n, o]]], rows: [row(STORY, readyStory, working(n))] })).toEqual([])
    }
  })

  it('is not due for a thread already settled, archived, or deleted', () => {
    for (const closed of [{ settledAt: ago(MIN) }, { archivedAt: ago(MIN) }, { deletedAt: ago(MIN) }]) {
      const o = thread({ threadId: threadIdFor(STORY, 'old'), createdAt: ago(60 * MIN), ...closed })
      const n = newer()
      expect(run_({ threads: [o, n], bound: [[STORY, [n, o]]], rows: [row(STORY, readyStory, working(n))] })).toEqual([])
    }
  })

  it('is not due for a thread without a dk. id', () => {
    const o = thread({ threadId: 'plain-old', createdAt: ago(60 * MIN) })
    const n = newer()
    expect(run_({ threads: [o, n], bound: [[STORY, [n, o]]], rows: [row(STORY, readyStory, working(n))] })).toEqual([])
  })

  it('is not due when the current thread has no dk. id', () => {
    const o = older()
    const n = thread({ threadId: 'plain-new', createdAt: ago(10 * MIN) })
    expect(run_({ threads: [o, n], bound: [[STORY, [n, o]]], rows: [row(STORY, readyStory, working(n))] })).toEqual([])
  })

  it('is not due for the current thread itself', () => {
    const n = newer()
    expect(run_({ threads: [n], bound: [[STORY, [n]]], rows: [row(STORY, readyStory, working(n))] })).toEqual([])
  })

  it('is not due once a settle-superseded record exists', () => {
    const o = older()
    const n = newer()
    const out = run_({
      threads: [o, n],
      bound: [[STORY, [n, o]]],
      rows: [row(STORY, readyStory, working(n))],
      automation: [rec(o.threadId, 'settle-superseded')],
    })
    expect(out).toEqual([])
  })
})

describe('goal', () => {
  it('is due when the newest assistant message has a GOAL: line', () => {
    const m = msg({ text: 'Plan done.\nGOAL: all tests in tests/unit pass\nBye' })
    const t = thread({ messages: [m] })
    const out = run_({ threads: [t], rows: [row(STORY, readyStory, working(t))] })
    // The condition runs through the end of the reply, as the retired goal watcher's parser did: a Done-when is often several lines.
    expect(out).toEqual([{ rule: 'goal', threadId: t.threadId, subject: STORY, messageId: m.id, condition: 'all tests in tests/unit pass\nBye' }])
  })

  it('reads a GOAL: line wrapped in markdown, with a multi-line condition', () => {
    const m = msg({ text: 'Plan done.\n**GOAL:** all pass\n- tests/unit\n- tests/integration' })
    const t = thread({ messages: [m] })
    const out = run_({ threads: [t], rows: [row(STORY, readyStory, working(t))] })
    expect(out).toMatchObject([{ rule: 'goal', condition: 'all pass\n- tests/unit\n- tests/integration' }])
  })

  it('reads the newest assistant message only', () => {
    const newest = msg({ text: 'No goal here', createdAt: ago(MIN) })
    const older = msg({ text: 'GOAL: old one', createdAt: ago(5 * MIN) })
    const t = thread({ messages: [newest, older] })
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, working(t))] })).toEqual([])
  })

  it('is not due once a goal record exists for that message id', () => {
    const m = msg({ text: 'GOAL: ship it' })
    const t = thread({ messages: [m] })
    const out = run_({
      threads: [t],
      rows: [row(STORY, readyStory, working(t))],
      automation: [rec(t.threadId, 'goal', { key: m.id })],
    })
    expect(out).toEqual([])
  })

  it('is not due for a newer message when a goal record exists for the thread under any key', () => {
    const m = msg({ text: 'GOAL: ship it' })
    const t = thread({ messages: [m] })
    const out = run_({
      threads: [t],
      rows: [row(STORY, readyStory, working(t))],
      automation: [rec(t.threadId, 'goal', { key: 'older-message' })],
    })
    expect(out).toEqual([])
  })

  it('is still due when the goal record belongs to another thread', () => {
    const t = thread({ messages: [msg({ text: 'GOAL: ship it' })] })
    const out = run_({
      threads: [t],
      rows: [row(STORY, readyStory, working(t))],
      automation: [rec('other-thread', 'goal', { key: 'older-message' })],
    })
    expect(out).toHaveLength(1)
  })

  it('is not due while the message is still streaming', () => {
    const t = thread({ messages: [msg({ text: 'GOAL: ship i', streaming: true })] })
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, working(t))] })).toEqual([])
  })

  it('is not due for a user message with a GOAL: line', () => {
    const t = thread({ runs: [run('running')], messages: [msg({ role: 'user', text: 'GOAL: ship it' })] })
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, working(t))] })).toEqual([])
  })
})

describe('settle-blocked', () => {
  const merge = (t: ThreadFacts, ref: string, draining = false): Work =>
    ended(t, { kind: 'waiting-on', pr: null, text: 'the parser story', wait: { kind: 'merge', ref, trigger: 'close' } }, draining)
  const story = (over: Partial<IssueFacts> = {}): IssueFacts => issueFacts('o/r', 1, over)
  const dep = (ref: string) => ({ ref, state: 'open' as const })

  it('settles a close wait whether or not the story links that dependency, since the marker carries the ref', () => {
    const t = thread()
    const w = ended(t, { kind: 'waiting-on', pr: null, text: '', wait: { kind: 'merge', ref: '#582', trigger: 'close' } })
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, w)], issues: [story({ blockedBy: [dep('o/r#582')] })] })).toMatchObject([{ rule: 'settle-blocked' }])
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, w)], issues: [story({ blockedBy: [dep('o/r#583')] })] })).toMatchObject([{ rule: 'settle-blocked' }])
  })

  it('settles a wait on an unlinked issue the snapshot holds no PR for', () => {
    const t = thread()
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, merge(t, '#582'))], issues: [story()] })).toMatchObject([{ rule: 'settle-blocked', threadId: t.threadId, subject: STORY }])
  })

  it('settles a wait on a ref that matches no open PR or issue of the snapshot (a merged PR the mirror dropped)', () => {
    const t = thread()
    const w = merge(t, '#582')
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, w)], issues: [story()], prs: [pr({ number: 583 })] })).toMatchObject([{ rule: 'settle-blocked' }])
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, w)], issues: [story()], prs: [pr({ number: 582, repo: 'o/other' })] })).toMatchObject([{ rule: 'settle-blocked' }])
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, merge(t, 'x/y#9'))], issues: [story()] })).toMatchObject([{ rule: 'settle-blocked' }])
  })

  it('settles a wait on an open PR of the repo with no blocked_by link, since the API cannot link a PR', () => {
    const t = thread()
    const w = merge(t, '#582')
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, w)], issues: [story()], prs: [pr({ number: 582 })] })).toMatchObject([{ rule: 'settle-blocked' }])
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, merge(t, 'o/r#582'))], issues: [story()], prs: [pr({ number: 582 })] })).toMatchObject([{ rule: 'settle-blocked' }])
  })

  it('does not settle a merge wait whose ref is malformed, or whose story is missing from the snapshot', () => {
    const t = thread()
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, merge(t, 'not-a-ref'))], issues: [story()] })).toEqual([])
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, merge(t, '#582'))] })).toEqual([])
  })

  it('settles named PERSON and valid UNTIL waits on an open story', () => {
    const t = thread()
    for (const wait of [{ kind: 'person' as const, login: 'Kiya-Rah' }, { kind: 'person' as const, login: 'alice-bot' }, { kind: 'until' as const, date: '2026-10-08' }, { kind: 'until' as const, date: '2026-10-11' }]) {
      const w = ended(t, { kind: 'waiting-on', pr: null, text: 'waiting', wait })
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, w)], issues: [story()] })).toMatchObject([{ rule: 'settle-blocked', threadId: t.threadId, subject: STORY }])
    }
  })

  it('does not settle a bot, invalid date, draining run, or missing story', () => {
    const t = thread()
    const w = (wait: Extract<Ending, { kind: 'waiting-on' }>['wait'], draining = false) => ended(t, { kind: 'waiting-on', pr: null, text: 'waiting', wait }, draining)
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, w({ kind: 'person', login: 'docketship[bot]' }))], issues: [story()] })).toEqual([])
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, w({ kind: 'until', date: 'not-a-date' }))], issues: [story()] })).toEqual([])
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, w({ kind: 'person', login: 'alice' }, true))], issues: [story()] })).toEqual([])
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, w({ kind: 'person', login: 'alice' }))] })).toEqual([])
  })

  it('is due for a MERGE ending whose bare ref a story blocked_by link names', () => {
    const t = thread()
    const out = run_({ threads: [t], rows: [row(STORY, readyStory, merge(t, '#582'))], issues: [story({ blockedBy: [dep('o/r#582')] })] })
    expect(out).toEqual([{ rule: 'settle-blocked', threadId: t.threadId, subject: STORY }])
  })

  it('is due when a blocked_by edge or a qualified ref names the dependency', () => {
    const t = thread()
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, merge(t, '#582'))], issues: [story({ blockedBy: [dep('o/r#582')] })] })).toMatchObject([{ rule: 'settle-blocked' }])
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, merge(t, 'x/y#7'))], issues: [story({ blockedBy: [dep('x/y#7')] })] })).toMatchObject([{ rule: 'settle-blocked' }])
  })

  it('is due when the story does not name the ref', () => {
    const t = thread()
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, merge(t, '#582'))], issues: [story({ blockedBy: [dep('o/r#583')] })] })).toMatchObject([{ rule: 'settle-blocked' }])
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, merge(t, '#582'))], issues: [story()] })).toMatchObject([{ rule: 'settle-blocked' }])
  })

  it('emits nothing while the run drains, and not twice for one thread', () => {
    const t = thread()
    const issues = [story({ blockedBy: [dep('o/r#582')] })]
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, merge(t, '#582', true))], issues })).toEqual([])
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, merge(t, '#582'))], issues, automation: [rec(t.threadId, 'settle-blocked')] })).toEqual([])
  })

  it('does not settle for a CHECKS ending that names the same number', () => {
    const t = thread()
    const w = ended(t, { kind: 'waiting-on', pr: null, text: 'CI', wait: { kind: 'checks', pr: null } })
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, w)], issues: [story({ blockedBy: [dep('o/r#582')] })] })).toEqual([])
  })

  it('ranks right after settle-on-done and settle-superseded', () => {
    const t = thread()
    const issues = [story({ blockedBy: [dep('o/r#582')] })]
    expect(run_({ threads: [t], rows: [row(STORY, closedStory, merge(t, '#582'))], issues })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
    const t2 = thread({ messages: [msg({ text: 'GOAL: x' })] })
    expect(run_({ threads: [t2], rows: [row(STORY, readyStory, merge(t2, '#582'))], issues })).toMatchObject([{ rule: 'settle-blocked' }])
  })
})

describe('wake', () => {
  const waiting = (t: ThreadFacts, number: number | null = 12, repo = 'o/r') =>
    ended(t, {
      kind: 'waiting-on',
      pr: number === null ? null : { repo, number, url: '' },
      text: `PR #${number}`,
      wait: { kind: 'checks', pr: number === null ? null : { repo, number, url: '' } },
    })

  it('is due when no wake has been recorded', () => {
    const t = thread()
    const out = run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [pr({ checks: 'failure' })] })
    expect(out).toEqual([
      {
        rule: 'wake',
        threadId: t.threadId,
        subject: STORY,
        pr: { repo: 'o/r', number: 12, url: 'https://github.com/o/r/pull/12' },
        text: 'PR #12 changed: checks failure, mergeable MERGEABLE',
        value: expect.stringMatching(/^failure\|MERGEABLE\|[0-9a-f]{12}$/),
      },
    ])
  })

  it('is due when checks or mergeability differ from the newest wake record', () => {
    const t = thread()
    const records = [
      rec(t.threadId, 'wake', { value: 'failure|MERGEABLE', at: ago(30 * MIN) }),
      rec(t.threadId, 'wake', { value: 'pending|MERGEABLE', at: ago(10 * MIN) }),
    ]
    const out = run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [pr({ checks: 'success' })], automation: records })
    expect(out).toMatchObject([{ rule: 'wake', value: expect.stringMatching(/^success\|MERGEABLE\|/) }])
    const mergeable = run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [pr({ checks: 'pending', mergeable: 'CONFLICTING' })], automation: records })
    expect(mergeable).toMatchObject([{ rule: 'wake', value: expect.stringMatching(/^pending\|CONFLICTING\|/) }])
  })

  it('records a failing rollup with a check still running as pending, so the wake waits for the last check', () => {
    const t = thread()
    const out = run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [pr({ checks: 'failure', checksRunning: true })] })
    expect(out).toMatchObject([{ rule: 'wake', value: expect.stringMatching(/^pending\|MERGEABLE\|/) }])
  })

  // docketship#4563: the wake reads the head through the repo's check tiers, so a failing batch context moves neither the recorded checks value nor the progress fingerprint.
  describe('under check tiers (docketship#4563)', () => {
    const ok = (name: string) => ({ name, conclusion: 'SUCCESS', state: null })
    const bad = (name: string) => ({ name, conclusion: 'FAILURE', state: null })
    const tiers = { ready: ['typecheck'], batch: ['integration'] }
    const policy = (checks: typeof tiers | undefined): PolicySnapshot => ({ repos: { 'o/r': { ...DEFAULT_REPO_POLICY, ...(checks === undefined ? {} : { checks }) } } })
    const green = () => pr({ checks: 'success', checkContexts: [ok('typecheck')] })
    const batchRed = () => pr({ checks: 'failure', checkContexts: [ok('typecheck'), bad('integration')], failingChecks: [{ name: 'integration', signature: 'FAILURE' }] })

    it('wakes with the ready tier\'s checks value for a head whose batch context fails', () => {
      const t = thread()
      const out = run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [batchRed()], policy: policy(tiers) })
      expect(out).toMatchObject([{ rule: 'wake', text: 'PR #12 changed: checks success, mergeable MERGEABLE', value: expect.stringMatching(/^success\|MERGEABLE\|/) }])
    })

    it('does not wake again when only a batch context flips after the last wake', () => {
      const t = thread()
      const first = run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [green()], policy: policy(tiers) })
      const value = (first[0] as { value: string }).value
      const records = [rec(t.threadId, 'wake', { value, at: ago(10 * MIN) })]
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [batchRed()], policy: policy(tiers), automation: records })).toEqual([])
    })

    it('wakes on the whole rollup for a repo with no checks key, where the same flip is a change', () => {
      const t = thread()
      const first = run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [green()], policy: policy(undefined) })
      const records = [rec(t.threadId, 'wake', { value: (first[0] as { value: string }).value, at: ago(10 * MIN) })]
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [batchRed()], policy: policy(undefined), automation: records })).toMatchObject([{ rule: 'wake', value: expect.stringMatching(/^failure\|MERGEABLE\|/) }])
    })
  })

  // #1023: GitHub answers mergeability UNKNOWN until it computes it; the flip woke the thread five times for two states.
  it('does not wake when only the mergeability flaps through UNKNOWN', () => {
    const t = thread()
    const records = [rec(t.threadId, 'wake', { value: 'failure|MERGEABLE', at: ago(10 * MIN) })]
    // UNKNOWN is not a state: no wake either way while the checks are unchanged.
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [pr({ checks: 'failure', mergeable: 'UNKNOWN' })], automation: records })).toEqual([])
    const fromUnknown = [rec(t.threadId, 'wake', { value: 'failure|UNKNOWN', at: ago(10 * MIN) })]
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [pr({ checks: 'failure', mergeable: 'MERGEABLE' })], automation: fromUnknown })).toEqual([])
  })

  it('still wakes when a known mergeable value changes while checks are unchanged', () => {
    const t = thread()
    const records = [rec(t.threadId, 'wake', { value: 'pending|MERGEABLE', at: ago(10 * MIN) })]
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [pr({ checks: 'pending', mergeable: 'CONFLICTING' })], automation: records })).toMatchObject([{ rule: 'wake', value: expect.stringMatching(/^pending\|CONFLICTING\|/) }])
  })

  it('compares against the newest record, not an older one', () => {
    const t = thread()
    const records = [
      rec(t.threadId, 'wake', { value: 'success|MERGEABLE', at: ago(30 * MIN) }),
      rec(t.threadId, 'wake', { value: 'pending|MERGEABLE', at: ago(10 * MIN) }),
    ]
    const out = run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [pr({ checks: 'pending' })], automation: records })
    expect(out).toEqual([])
  })

  it('is not due when the values match the last wake', () => {
    const t = thread()
    const out = run_({
      threads: [t],
      rows: [row(STORY, readyStory, waiting(t))],
      prs: [pr()],
      automation: [rec(t.threadId, 'wake', { value: 'success|MERGEABLE' })],
    })
    expect(out).toEqual([])
  })

  describe('(#1074) progress fingerprint', () => {
    const failing = [{ name: 'build', signature: 'FAILURE' }]
    const red = (over: Partial<PrSnapshot> = {}) => pr({ checks: 'failure', failingChecks: failing, ...over })
    const fp = (p: PrSnapshot) => progressFingerprint(p, undefined)

    it('records the fingerprint in the wake value', () => {
      const t = thread()
      const out = run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [red()] })
      expect(out).toMatchObject([{ rule: 'wake', value: `failure|MERGEABLE|${fp(red())}` }])
    })

    it('does not wake when the fingerprint matches the last wake, even if the check text differs', () => {
      const t = thread()
      const records = [rec(t.threadId, 'wake', { value: `failure|MERGEABLE|${fp(red())}` })]
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [red()], automation: records })).toEqual([])
    })

    it('wakes when the same failing check fails on a new head sha', () => {
      const t = thread()
      const records = [rec(t.threadId, 'wake', { value: `failure|MERGEABLE|${fp(red())}` })]
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [red({ headSha: 'def456' })], automation: records })).toMatchObject([{ rule: 'wake' }])
    })

    it('wakes on a newly conflicting PR whose fingerprint is unchanged', () => {
      const t = thread()
      const records = [rec(t.threadId, 'wake', { value: `failure|MERGEABLE|${fp(red())}` })]
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [red({ mergeable: 'CONFLICTING' })], automation: records })).toMatchObject([{ rule: 'wake' }])
    })

    it('sends no wake for a PR in Merge: held', () => {
      const t = thread()
      const held = pr({ checks: 'success' })
      const prRow = row(PR, { kind: 'needs-review', holds: ['risk some'] }, null)
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t)), prRow], prs: [held] })).toEqual([])
      // The same PR with no hold row wakes the thread, so the hold is what stops it.
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [held] })).toMatchObject([{ rule: 'wake' }])
    })

    it('sends no wake while the story waits on a decision', () => {
      const t = thread()
      const issues = [issueFacts('o/r', 1, { labels: ['needs-decision'] })]
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [red()], issues })).toEqual([])
    })
  })

  it('matches the PR by repo case-insensitively', () => {
    const t = thread()
    const out = run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t, 12, 'O/R'))], prs: [pr()] })
    expect(out).toHaveLength(1)
  })

  it('uses the row repo when the ending names only a PR number', () => {
    const t = thread()
    const out = run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t, 12, ''))], prs: [pr()] })
    expect(out).toHaveLength(1)
  })

  it('is not due with no pr in the ending, no matching snapshot, or another repo or number', () => {
    const t = thread()
    const rules = (input: Parameters<typeof run_>[0]) => run_(input).map((a) => a.rule)
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, waiting(t, null))], prs: [pr()] })).toEqual([])
    // A PR the open snapshot does not list is a stop-wakes candidate, never a wake.
    expect(rules({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [] })).toEqual(['stop-wakes'])
    expect(rules({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [pr({ number: 13 })] })).toEqual(['stop-wakes'])
    expect(rules({ threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [pr({ repo: 'o/other' })] })).toEqual(['stop-wakes'])
  })

  it('(BRIEF-9) resolves a PR-less ending to the one open PR that closes the story, and to no PR when there are none or several', () => {
    const t = thread()
    const input = { threads: [t], rows: [row(STORY, readyStory, waiting(t, null))] }
    expect(run_({ ...input, prs: [pr({ closes: [STORY] })] })).toMatchObject([
      { rule: 'wake', threadId: t.threadId, subject: STORY, pr: { repo: 'o/r', number: 12 }, value: expect.stringMatching(/^success\|MERGEABLE\|/) },
    ])
    expect(run_({ ...input, prs: [] })).toEqual([])
    expect(run_({ ...input, prs: [pr({ closes: [] })] })).toEqual([])
    expect(run_({ ...input, prs: [pr({ closes: [STORY] }), pr({ key: 'pr:o/r#13', number: 13, closes: [STORY] })] })).toEqual([])
    expect(run_({ ...input, prs: [pr({ closes: [STORY] })], automation: [rec(t.threadId, 'wake', { value: 'success|MERGEABLE' })] })).toEqual([])
  })

  it('(#566) offers stop-wakes once per thread and PR, and never beside a PR the snapshot lists', () => {
    const t = thread()
    const input = { threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [] }
    const [action] = run_(input)
    expect(action).toMatchObject({ rule: 'stop-wakes', threadId: t.threadId, subject: STORY, pr: { repo: 'o/r', number: 12 } })
    expect(run_({ ...input, automation: [rec(t.threadId, 'stop-wakes', { key: 'o/r#12' })] })).toEqual([])
    expect(run_({ ...input, prs: [pr()] }).map((a) => a.rule)).toEqual(['wake'])
  })

  it('(#819) a WAITING ON CHECKS line naming the story number follows the one open PR that closes the story', () => {
    const t = thread()
    const input = { threads: [t], rows: [row(STORY, readyStory, waiting(t, 1))] }
    expect(run_({ ...input, prs: [pr({ closes: [STORY] })] })).toMatchObject([{ rule: 'wake', subject: STORY, pr: { repo: 'o/r', number: 12 } }])
    // No closing PR, or several: no lookup of the story number as a PR, no wake.
    expect(run_({ ...input, prs: [] })).toEqual([])
    expect(run_({ ...input, prs: [pr({ closes: [STORY] }), pr({ key: 'pr:o/r#13', number: 13, closes: [STORY] })] })).toEqual([])
    // A real open PR numbered like the story still wins as a PR.
    expect(run_({ ...input, prs: [pr({ key: 'pr:o/r#1', number: 1 })] }).map((a) => a.rule)).toEqual(['wake'])
  })

  it('(#980) a previous failed stop-wakes lookup does not permanently block a retry', () => {
    const t = thread({ messages: [msg({ id: 'm-fail' })] })
    const input = { threads: [t], rows: [row(STORY, readyStory, waiting(t))], prs: [] }
    const [action] = run_(input)
    expect(action).toMatchObject({ rule: 'stop-wakes', messageId: 'm-fail' })
    expect(run_({ ...input, automation: [rec(t.threadId, 'stop-wakes', { key: 'o/r#12@m-fail' })] })).toHaveLength(1)
    expect(run_({ ...input, automation: [rec(t.threadId, 'stop-wakes', { key: 'o/r#12@m0' })] })).toHaveLength(1)
  })

  it('ignores a wake record for another PR key', () => {
    const t = thread()
    const out = run_({
      threads: [t],
      rows: [row(STORY, readyStory, waiting(t))],
      prs: [pr()],
      automation: [rec(t.threadId, 'wake', { key: 'pr:o/r#99', value: 'success|MERGEABLE' })],
    })
    expect(out).toHaveLength(1)
  })
})

describe('nudge', () => {
  const silent = (t: ThreadFacts) => ended(t, { kind: 'silent' })

  it('is due for a silent ending with count 1', () => {
    const t = thread()
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, silent(t))] })).toEqual([
      { rule: 'nudge', threadId: t.threadId, subject: STORY, count: 1, fingerprint: expect.any(String) },
    ])
  })

  it('counts prior nudge records', () => {
    const t = thread()
    const out = run_({
      threads: [t],
      rows: [row(STORY, readyStory, silent(t))],
      automation: [rec(t.threadId, 'nudge', { at: ago(9 * MIN) })],
    })
    expect(out).toEqual([{ rule: 'nudge', threadId: t.threadId, subject: STORY, count: 2, fingerprint: expect.any(String) }])
  })

  it('is not due at the cap', () => {
    const t = thread()
    const out = run_({
      threads: [t],
      rows: [row(STORY, readyStory, silent(t))],
      automation: [rec(t.threadId, 'nudge', { at: ago(9 * MIN) }), rec(t.threadId, 'nudge', { at: ago(8 * MIN) })],
    })
    expect(out).toEqual([])
  })

  // docketship#3457: a stored brief that breaks the Recommendation rule gets one nudge per assistant message.
  describe('(#3457) stored brief', () => {
    const waitingOnJames: Ending = { kind: 'waiting-on', pr: null, text: 'WAITING ON JAMES: Should X? (Claude cannot pick)', wait: { kind: 'james' } }
    const brief = (recommendation: string, head: string | null = null): Brief => ({ head, parts: { what: 'w', why: 'y', evidence: 'e', recommendation, options: '- Keep it: stays\n- Move it (Recommended): moves' } })
    const BAD = brief('Keep it, because it is small.')
    const GOOD = brief('Move it, because the client owns backoff.')

    it('is due for a story whose issue brief opens its Recommendation with an option other than the marked one, with the failed rule as text', () => {
      const t = thread({ messages: [msg()] })
      const out = run_({ threads: [t], rows: [row(STORY, readyStory, ended(t, waitingOnJames))], issues: [issueFacts('o/r', 1, { brief: BAD })] })
      expect(out).toEqual([{ rule: 'nudge', threadId: t.threadId, subject: STORY, count: 1, messageId: t.messages[0]?.id, fingerprint: expect.any(String), text: expect.stringContaining('the option marked (Recommended) is "Move it"') }])
    })

    it('is not due when the brief passes, when the story has no brief, or when the thread already got a nudge for its newest message', () => {
      const t = thread({ messages: [msg({ id: 'newest' })] })
      const base = { threads: [t], rows: [row(STORY, readyStory, ended(t, waitingOnJames))] }
      expect(run_({ ...base, issues: [issueFacts('o/r', 1, { brief: GOOD })] })).toEqual([])
      expect(run_({ ...base, issues: [issueFacts('o/r', 1)] })).toEqual([])
      expect(run_({ ...base, issues: [issueFacts('o/r', 1, { brief: BAD })], automation: [rec(t.threadId, 'nudge', { key: 'newest', status: 'sent' })] })).toEqual([])
    })

    it('reads a PR row\'s brief only while it names the PR head, and tells the thread to post with --pr', () => {
      const t = thread({ messages: [msg()] })
      const input = { threads: [t], rows: [row(PR, readyStory, ended(t, waitingOnJames))] }
      expect(run_({ ...input, prs: [pr({ brief: brief(BAD.parts.recommendation, 'zzz999') })] })).toEqual([])
      const out = run_({ ...input, prs: [pr({ brief: brief(BAD.parts.recommendation, 'abc123') })] })
      expect(out).toEqual([expect.objectContaining({ rule: 'nudge', subject: PR, text: expect.stringContaining('o/r 12 --pr --file <path>') })])
    })
  })

  describe('no nudge to a thread waiting on the owner after the owner replied', () => {
    const waitingOnJames: Ending = { kind: 'waiting-on', pr: null, text: 'WAITING ON JAMES: Should X? (Claude cannot pick)', wait: { kind: 'james' } }
    const BAD: Brief = { head: null, parts: { what: 'w', why: 'y', evidence: 'e', recommendation: 'Keep it, because it is small.', options: '- Keep it: stays\n- Move it (Recommended): moves' } }
    const waitingThread = (): ThreadFacts => thread({ messages: [msg({ id: 'q1', createdAt: ago(12 * MIN) }), msg({ id: 'owner', role: 'user', createdAt: ago(5 * MIN) }), msg({ id: 'q2', createdAt: ago(MIN) })] })

    it('sends none for a bad brief once an earlier nudge exists and the owner wrote after it', () => {
      const t = waitingThread()
      const out = run_({ threads: [t], rows: [row(STORY, readyStory, ended(t, waitingOnJames))], issues: [issueFacts('o/r', 1, { brief: BAD })], automation: [rec(t.threadId, 'nudge', { at: ago(9 * MIN), key: 'q1' })] })
      expect(out).toEqual([])
    })

    it('still sends the first nudge, and one when the owner has not written since the last nudge', () => {
      const t = thread({ messages: [msg({ id: 'q1', createdAt: ago(12 * MIN) }), msg({ id: 'q2', createdAt: ago(MIN) })] })
      const base = { threads: [t], rows: [row(STORY, readyStory, ended(t, waitingOnJames))], issues: [issueFacts('o/r', 1, { brief: BAD })] }
      expect(run_(base).map((a) => a.rule)).toEqual(['nudge'])
      expect(run_({ ...base, automation: [rec(t.threadId, 'nudge', { at: ago(9 * MIN), key: 'q1' })] }).map((a) => a.rule)).toEqual(['nudge'])
    })

    it('still nudges a silent ending after an owner reply', () => {
      const t = waitingThread()
      const out = run_({ threads: [t], rows: [row(STORY, readyStory, silent(t))], automation: [rec(t.threadId, 'nudge', { at: ago(9 * MIN), key: 'q1' })] })
      expect(out.map((a) => a.rule)).toEqual(['nudge'])
    })
  })

  describe('(#1090) progress fingerprint', () => {
    const closing = pr({ closes: [STORY] })

    it('is not due when the fingerprint equals the one recorded at the last nudge', () => {
      const t = thread()
      const out = run_({
        threads: [t],
        rows: [row(STORY, readyStory, silent(t))],
        prs: [closing],
        automation: [rec(t.threadId, 'nudge', { value: `success|MERGEABLE|${progressFingerprint(closing, undefined)}` })],
      })
      expect(out).toEqual([])
    })

    it('is due when the fingerprint changed since the last nudge', () => {
      const t = thread()
      const out = run_({
        threads: [t],
        rows: [row(STORY, readyStory, silent(t))],
        prs: [closing],
        automation: [rec(t.threadId, 'nudge', { value: `success|MERGEABLE|${'0'.repeat(12)}` })],
      })
      expect(out).toEqual([{ rule: 'nudge', threadId: t.threadId, subject: STORY, count: 2, fingerprint: progressFingerprint(closing, undefined) }])
    })

    // #4486: the delivery writes the nudge record's value as the bare fingerprint (`action.fingerprint`), with no `checks|mergeable|` prefix.
    describe('(#4486) a record whose value is the bare fingerprint', () => {
      const waitingOnJames: Ending = { kind: 'waiting-on', pr: null, text: 'WAITING ON JAMES: Should X? (Claude cannot pick)', wait: { kind: 'james' } }
      const BAD: Brief = { head: null, parts: { what: 'w', why: 'y', evidence: 'e', recommendation: 'Keep it, because it is small.', options: '- Keep it: stays\n- Move it (Recommended): moves' } }
      const twoReplies = (): ThreadFacts => thread({ messages: [msg({ id: 'q1', createdAt: ago(12 * MIN) }), msg({ id: 'q2', createdAt: ago(MIN) })] })
      const STALE = '0'.repeat(12)

      it('blocks the next untyped nudge at the same fingerprint, and sends it once the fingerprint moves', () => {
        const t = twoReplies()
        const base = { threads: [t], rows: [row(STORY, readyStory, silent(t))], prs: [closing] }
        expect(run_({ ...base, automation: [rec(t.threadId, 'nudge', { at: ago(9 * MIN), key: 'q1', value: progressFingerprint(closing, undefined) })] })).toEqual([])
        expect(run_({ ...base, automation: [rec(t.threadId, 'nudge', { at: ago(9 * MIN), key: 'q1', value: STALE })] }).map((a) => a.rule)).toEqual(['nudge'])
      })

      it('sends the next untyped nudge after the owner replied, because the cap resets at each owner message', () => {
        const t = thread({ messages: [msg({ id: 'q1', createdAt: ago(12 * MIN) }), msg({ id: 'owner', role: 'user', createdBy: 'user', createdAt: ago(5 * MIN) }), msg({ id: 'q2', createdAt: ago(MIN) })] })
        const out = run_({ threads: [t], rows: [row(STORY, readyStory, silent(t))], prs: [closing], automation: [rec(t.threadId, 'nudge', { at: ago(9 * MIN), key: 'q1', value: progressFingerprint(closing, undefined) })] })
        expect(out.map((a) => a.rule)).toEqual(['nudge'])
      })

      it('blocks the next limit nudge at the same fingerprint, and sends it once the fingerprint moves', () => {
        const t = twoReplies()
        const ending: Ending = { ...waitingOnJames, limit: 'its first sentence is 400 characters; the limit is 100.' }
        const base = { threads: [t], rows: [row(STORY, readyStory, ended(t, ending))], prs: [closing] }
        expect(run_({ ...base, automation: [rec(t.threadId, 'nudge', { at: ago(9 * MIN), key: 'q1', value: progressFingerprint(closing, undefined) })] })).toEqual([])
        expect(run_({ ...base, automation: [rec(t.threadId, 'nudge', { at: ago(9 * MIN), key: 'q1', value: STALE })] }).map((a) => a.rule)).toEqual(['nudge'])
      })

      it('a limit nudge tells the thread to keep commands, paths, and links in the message body above the line (docketship#22)', () => {
        const t = twoReplies()
        const ending: Ending = { ...waitingOnJames, limit: 'its first sentence is 400 characters; the limit is 100.' }
        const out = run_({ threads: [t], rows: [row(STORY, readyStory, ended(t, ending))], prs: [closing] })
        expect(out).toHaveLength(1)
        expect((out[0] as { text?: string }).text).toContain('Keep commands, paths, and links in the message body above the line')
      })

      // docketship#308: every `## Parked` bullet carries an Answer child, so the ended thread's WAITING ON OWNER question is stale and no nudge asks the thread to reword it.
      it('sends no limit nudge for a story whose parked bullets are all answered, and still sends it for the same ending without that fact', () => {
        const t = twoReplies()
        const ending: Ending = { ...waitingOnJames, limit: 'its first sentence is 400 characters; the limit is 100.' }
        const base = { threads: [t], rows: [row(STORY, readyStory, ended(t, ending))], prs: [closing] }
        expect(run_({ ...base, issues: [issueFacts('o/r', 1, { parkedAnswered: true })] })).toEqual([])
        expect(run_({ ...base, issues: [issueFacts('o/r', 1, {})] }).map((a) => a.rule)).toEqual(['nudge'])
      })

      it('blocks the next brief nudge at the same fingerprint, and sends it once the fingerprint moves', () => {
        const t = twoReplies()
        const issue = issueFacts('o/r', 1, { brief: BAD })
        const base = { threads: [t], rows: [row(STORY, readyStory, ended(t, waitingOnJames))], prs: [closing], issues: [issue] }
        const same = progressFingerprint(closing, issue)
        expect(run_({ ...base, automation: [rec(t.threadId, 'nudge', { at: ago(9 * MIN), key: 'q1', value: same })] })).toEqual([])
        expect(run_({ ...base, automation: [rec(t.threadId, 'nudge', { at: ago(9 * MIN), key: 'q1', value: STALE })] }).map((a) => a.rule)).toEqual(['nudge'])
      })
    })

    it('carries the fingerprint the record stores', () => {
      const t = thread()
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, silent(t))], prs: [closing] })).toEqual([
        { rule: 'nudge', threadId: t.threadId, subject: STORY, count: 1, fingerprint: progressFingerprint(closing, undefined) },
      ])
    })
  })

  it('a user message after the last nudge resets the count', () => {
    const reply = msg({ createdAt: ago(MIN) })
    const t = thread({ messages: [reply, msg({ role: 'user', createdAt: ago(2 * MIN), createdBy: null })] })
    const out = run_({
      threads: [t],
      rows: [row(STORY, readyStory, silent(t))],
      automation: [rec(t.threadId, 'nudge', { at: ago(9 * MIN) }), rec(t.threadId, 'nudge', { at: ago(8 * MIN) })],
    })
    expect(out).toEqual([{ rule: 'nudge', threadId: t.threadId, subject: STORY, count: 1, messageId: reply.id, fingerprint: expect.any(String) }])
  })

  it('a docketship-authored user message does not reset the count', () => {
    const t = thread({ messages: [msg({ createdAt: ago(MIN) }), msg({ role: 'user', createdAt: ago(2 * MIN), createdBy: 'docketship' })] })
    const out = run_({
      threads: [t],
      rows: [row(STORY, readyStory, silent(t))],
      automation: [rec(t.threadId, 'nudge', { at: ago(9 * MIN) }), rec(t.threadId, 'nudge', { at: ago(8 * MIN) })],
    })
    expect(out).toEqual([])
  })

  it('names the newest assistant message the nudge answers', () => {
    const m = msg({ text: 'I think that is all.' })
    const t = thread({ messages: [m] })
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, silent(t))] })).toEqual([
      { rule: 'nudge', threadId: t.threadId, subject: STORY, count: 1, messageId: m.id, fingerprint: expect.any(String) },
    ])
  })

  // docketship#1166: a reply that says it is watching its own PR is waiting on GitHub, not on an ending.
  it("waits for the thread's own PR while its checks are still running", () => {
    const t = thread({ messages: [msg({ text: "Checks are queued; I'm watching the PR." })] })
    expect(run_({ threads: [t], rows: [row(PR, readyStory, silent(t))], prs: [pr({ checks: 'pending' })] })).toEqual([])
  })

  it('nudges once the PR checks settle and the reply is still silent', () => {
    const m = msg({ text: "Checks are queued; I'm watching the PR." })
    const t = thread({ messages: [m] })
    expect(run_({ threads: [t], rows: [row(PR, readyStory, silent(t))], prs: [pr({ checks: 'success' })] })).toEqual([
      { rule: 'nudge', threadId: t.threadId, subject: PR, count: 1, messageId: m.id, fingerprint: expect.any(String) },
    ])
  })

  it('waits while GitHub has not reported the checks on a fresh PR', () => {
    const t = thread({ messages: [msg({ text: "I'm watching the PR." })] })
    expect(run_({ threads: [t], rows: [row(PR, readyStory, silent(t))], prs: [pr({ createdAt: ago(MIN), checks: 'none' })] })).toEqual([])
  })

  it('nudges when a PR has carried no checks for longer than GitHub takes to report them', () => {
    const t = thread({ messages: [msg({ text: "I'm watching the PR." })] })
    expect(run_({ threads: [t], rows: [row(PR, readyStory, silent(t))], prs: [pr({ checks: 'none' })] })).toHaveLength(1)
  })

  it('waits while GitHub has not computed the PR mergeability', () => {
    const t = thread({ messages: [msg({ text: "I'm watching the PR." })] })
    expect(run_({ threads: [t], rows: [row(PR, readyStory, silent(t))], prs: [pr({ createdAt: ago(MIN), mergeable: 'UNKNOWN' })] })).toEqual([])
  })

  it('does not wait past the nudge window, so a check that never finishes cannot strand the thread', () => {
    const t = thread({ messages: [msg({ text: "I'm watching the PR.", createdAt: ago(2 * 60 * MIN + MIN) })] })
    expect(run_({ threads: [t], rows: [row(PR, readyStory, silent(t))], prs: [pr({ checks: 'pending' })] })).toHaveLength(1)
  })

  it('waits on a draft PR while its checks run', () => {
    const t = thread({ messages: [msg({ text: "I'm watching the PR." })] })
    expect(run_({ threads: [t], rows: [row(PR, readyStory, silent(t))], prs: [pr({ isDraft: true, checks: 'pending' })] })).toEqual([])
  })

  it('does not hold the nudge on a pending PR the thread does not own', () => {
    const t = thread({ messages: [msg({ text: 'Done for now.' })] })
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, silent(t))], issues: [issueFacts('o/r', 1)], prs: [pr({ checks: 'pending' })] })).toHaveLength(1)
  })

  it('waits for the PR closing a story while its checks are still running', () => {
    const t = thread({ messages: [msg({ text: "I'm watching the PR." })] })
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, silent(t))], issues: [issueFacts('o/r', 1)], prs: [pr({ closes: [STORY], checks: 'pending' })] })).toEqual([])
  })

  it('waits for a PR the thread linked explicitly, even when it closes another story', () => {
    const t = thread({ messages: [msg({ text: "I'm watching the PR." })], pullRequests: [{ repo: 'o/r', number: 12, source: 'agent' }] })
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, silent(t))], issues: [issueFacts('o/r', 1)], prs: [pr({ checks: 'pending' })] })).toEqual([])
  })

  it('ignores a branch-name guess at the thread PR', () => {
    const t = thread({ messages: [msg({ text: 'Done for now.' })], pullRequests: [{ repo: 'o/r', number: 12, source: 'branch' }] })
    expect(run_({ threads: [t], rows: [row(STORY, readyStory, silent(t))], issues: [issueFacts('o/r', 1)], prs: [pr({ checks: 'pending' })] })).toHaveLength(1)
  })

  it('is not due when a nudge record carries the newest assistant message id (once per message id)', () => {
    const m = msg({ text: 'I think that is all.' })
    const t = thread({ messages: [m] })
    const out = run_({
      threads: [t],
      rows: [row(STORY, readyStory, silent(t))],
      automation: [rec(t.threadId, 'nudge', { key: m.id })],
    })
    expect(out).toEqual([])
  })

  it('is due for a newer assistant message when only an older message id has a nudge record', () => {
    const older = msg({ text: 'first', createdAt: ago(5 * MIN) })
    const newest = msg({ text: 'second', createdAt: ago(MIN) })
    const t = thread({ messages: [newest, older] })
    const out = run_({
      threads: [t],
      rows: [row(STORY, readyStory, silent(t))],
      automation: [rec(t.threadId, 'nudge', { key: older.id, at: ago(4 * MIN) })],
    })
    expect(out).toEqual([{ rule: 'nudge', threadId: t.threadId, subject: STORY, count: 2, messageId: newest.id, fingerprint: expect.any(String) }])
  })

  it('ignores a nudge record for the same message id on another thread', () => {
    const m = msg({ text: 'I think that is all.' })
    const t = thread({ messages: [m] })
    const out = run_({
      threads: [t],
      rows: [row(STORY, readyStory, silent(t))],
      automation: [rec('another-thread', 'nudge', { key: m.id })],
    })
    expect(out).toHaveLength(1)
  })

  it('yields settle-on-done instead of a nudge when facts are closed', () => {
    const t = thread()
    expect(run_({ threads: [t], rows: [row(STORY, closedStory, silent(t))] })).toMatchObject([{ rule: 'settle-on-done' }])
  })

  it('is not due for other endings', () => {
    const t = thread()
    // docketship#1688: claims-done on an open story with no PR settles (settle-on-done), so it is no longer an ending the nudge skips.
    for (const ending of [{ kind: 'missing' }, { kind: 'question', text: 'q?' }] as const) {
      expect(run_({ threads: [t], rows: [row(STORY, readyStory, ended(t, ending))] })).toEqual([])
    }
  })
})

describe('auto-merge', () => {
  const auto = (mergesAt: string): Facts => ({ kind: 'auto', mergesAt })

  it('is due at mergesAt with the snapshot head sha', () => {
    const out = run_({ rows: [row(PR, auto(ago(0)), null)], prs: [pr()] })
    expect(out).toEqual([
      { rule: 'auto-merge', subject: PR, pr: { repo: 'o/r', number: 12, url: 'https://github.com/o/r/pull/12' }, headSha: 'abc123' },
    ])
  })

  it('is due after mergesAt', () => {
    expect(run_({ rows: [row(PR, auto(ago(MIN)), null)], prs: [pr()] })).toHaveLength(1)
  })

  it('is not due before mergesAt', () => {
    expect(run_({ rows: [row(PR, auto(new Date(NOW.getTime() + 1).toISOString()), null)], prs: [pr()] })).toEqual([])
  })

  it('is not due once a record for that head sha exists, but is due for a new sha', () => {
    const records = [rec('', 'auto-merge', { key: 'abc123' })]
    expect(run_({ rows: [row(PR, auto(ago(MIN)), null)], prs: [pr()], automation: records })).toEqual([])
    expect(run_({ rows: [row(PR, auto(ago(MIN)), null)], prs: [pr({ headSha: 'def456' })], automation: records })).toHaveLength(1)
  })

  describe('a merge that failed on red checks (docketship#2869)', () => {
    const failed = (n = 1, key = 'abc123'): AutomationRecord[] => Array.from({ length: n }, () => rec('', 'auto-merge', { key, value: `#12 has checks failing` }))
    const due = (records: AutomationRecord[], over: Partial<PrSnapshot> = {}): AutomationAction[] => run_({ rows: [row(PR, auto(ago(MIN)), null)], prs: [pr(over)], automation: records })

    it('is due again at the same sha once its checks read green after a has-checks-failing failure', () => {
      expect(due(failed())).toHaveLength(1)
      expect(due(failed(2))).toHaveLength(1)
    })

    it('stays not due while the checks at that sha are not green', () => {
      for (const checks of ['pending', 'failure'] as const) expect(due(failed(), { checks })).toEqual([])
    })

    it('a sent or ok record at the sha still blocks a second action, even after a has-checks-failing failure', () => {
      expect(due([rec('', 'auto-merge', { key: 'abc123' })])).toEqual([])
      expect(due([...failed(), rec('', 'auto-merge', { key: 'abc123' })])).toEqual([])
    })

    it('any other failure at the sha is final', () => {
      expect(due([rec('', 'auto-merge', { key: 'abc123', value: '#12 has a merge conflict with develop' })])).toEqual([])
      expect(due([...failed(), rec('', 'auto-merge', { key: 'abc123', value: '#12 is a draft' })])).toEqual([])
    })

    it('stops after three has-checks-failing failures at the same sha', () => {
      expect(due(failed(3))).toEqual([])
      expect(due(failed(4))).toEqual([])
    })

    it('counts failures per sha: three at an older sha leave a new sha due', () => {
      expect(due(failed(3, 'oldsha'))).toHaveLength(1)
    })
  })

  it('is not due for other PR facts, without a snapshot, or without a head sha', () => {
    expect(run_({ rows: [row(PR, { kind: 'mergeable' }, null)], prs: [pr()] })).toEqual([])
    expect(run_({ rows: [row(PR, auto(ago(MIN)), null)], prs: [] })).toEqual([])
    expect(run_({ rows: [row(PR, auto(ago(MIN)), null)], prs: [pr({ headSha: null })] })).toEqual([])
  })

  it('is not due unless the snapshot checks read success', () => {
    for (const checks of ['pending', 'failure', 'none'] as const) {
      expect(run_({ rows: [row(PR, auto(ago(MIN)), null)], prs: [pr({ checks })] })).toEqual([])
    }
  })

  it('is not due for a story row', () => {
    expect(run_({ rows: [row(STORY, auto(ago(MIN)), null)], prs: [pr()] })).toEqual([])
  })

  // #925: after the #888 handoff the build thread has settled at `gh pr create`, so no thread is alive when checks turn green.
  describe('a green story PR in a merge=true repo whose build thread has settled', () => {
    const mergeTrue = { ...DEFAULT_REPO_POLICY, risk: 'low' as const, autoMerge: true }
    const storyPr = (over: Partial<PrSnapshot> = {}): PrSnapshot => pr({ closes: [STORY], ...over })
    const prRow = (snap: PrSnapshot, policy = mergeTrue): Row => row(PR, prFacts(snap, [], policy, NOW), null)

    it('reads auto and merges at its head sha with no live thread and no Merge press', () => {
      const snap = storyPr()
      const settled = thread({ settledAt: ago(MIN), messages: [msg({ text: 'YOU CAN SETTLE THIS ISSUE NOW.' })] })
      const out = run_({ threads: [settled], rows: [prRow(snap)], prs: [snap] })
      expect(out).toEqual([
        { rule: 'auto-merge', subject: PR, pr: { repo: 'o/r', number: 12, url: 'https://github.com/o/r/pull/12' }, headSha: 'abc123' },
      ])
    })

    it('waits for the auto-merge window after the PR opened', () => {
      const snap = storyPr({ createdAt: ago(MIN) })
      expect(run_({ rows: [prRow(snap)], prs: [snap] })).toEqual([])
    })

    it('does not merge while checks are pending, so the Fix thread (not a merge) takes the PR', () => {
      const snap = storyPr({ checks: 'pending' })
      expect(run_({ rows: [prRow(snap)], prs: [snap] })).toEqual([])
    })

    it('does not merge in a repo without auto_merge, where only the Merge button merges', () => {
      const snap = storyPr()
      expect(run_({ rows: [prRow(snap, { ...mergeTrue, autoMerge: false })], prs: [snap] })).toEqual([])
    })
  })

  it('fires for a busy PR row and leaves the thread action alone', () => {
    const t = thread()
    const out = run_({ threads: [t], rows: [row(PR, auto(ago(MIN)), ended(t, { kind: 'silent' }))], prs: [pr()] })
    expect(out.map((a) => a.rule)).toEqual(['auto-merge', 'nudge'])
  })

  // docketship#4082: the pause switch holds the lane and nothing else.
  it('a paused repo still gets its thread rules: the merge is held with the reason and the nudge still fires', () => {
    const t = thread()
    const input = { threads: [t], rows: [row(PR, auto(ago(MIN)), ended(t, { kind: 'silent' }))], prs: [pr()], automation: [rec('lane:o/r', 'merge-pause', { value: 'registry outage' })] }
    expect(run_(input).map((a) => a.rule)).toEqual(['nudge'])
    const decision = explainDue({ rows: input.rows, bound: new Map(), allThreads: new Map([[t.threadId, t]]), launches: [], automation: input.automation, prs: input.prs, issues: [], budgets: DEFAULT_BUDGETS, now: NOW }).decisions.find((d) => d.rule === 'auto-merge')
    expect(decision?.reason).toBe('paused: registry outage')
  })
})

describe('the merge lane (#1146)', () => {
  const mergeTrue: RepoPolicy = { ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: true }
  const autoPr = (over: Partial<PrSnapshot> = {}): PrSnapshot => pr({ checks: 'success', ...over })
  const autoRow = (snap: PrSnapshot, policy = mergeTrue): Row => row(snap.key, prFacts(snap, [], policy, NOW), null)
  const mergedAction = (snap: PrSnapshot): AutomationAction => ({ rule: 'auto-merge', subject: snap.key, pr: { repo: snap.repo, number: snap.number, url: snap.url }, headSha: snap.headSha! })

  it('table: merges only when the policy, risk, hold, draft, checks, mergeability, window and prior record all allow it', () => {
    const mergeHold = { hold: [], holdPaths: [], labels: ['hold-me'] }
    const cases: Array<[string, PrSnapshot, Partial<RepoPolicy>, boolean]> = [
      ['all clear', autoPr(), {}, true],
      ['policy.auto_merge false', autoPr(), { autoMerge: false }, false],
      ['risk some', autoPr(), { risk: 'some' }, false],
      ['a story hold label', autoPr({ closes: [STORY] }), { mergeHold }, false],
      ['draft', autoPr({ isDraft: true }), {}, false],
      ['checks none', autoPr({ checks: 'none' }), {}, false],
      ['checks failure', autoPr({ checks: 'failure' }), {}, false],
      ['checks pending', autoPr({ checks: 'pending' }), {}, false],
      ['mergeable UNKNOWN', autoPr({ mergeable: 'UNKNOWN' }), {}, false],
      ['mergeable CONFLICTING', autoPr({ mergeable: 'CONFLICTING' }), {}, false],
      ['review changes requested', autoPr({ reviewDecision: 'CHANGES_REQUESTED' }), {}, false],
      ['window not passed', autoPr({ createdAt: ago(10 * MIN) }), {}, false],
      ['window passed', autoPr({ createdAt: ago(7 * 60 * MIN) }), {}, true],
      ['a record for this head sha already exists', autoPr({ createdAt: ago(7 * 60 * MIN), headSha: 'def456' }), {}, false],
    ]
    for (const [name, snap, policyOver, merges] of cases) {
      const policy = { ...mergeTrue, ...policyOver }
      const closedIssues = name === 'a story hold label' ? [issueFacts('o/r', 1, { labels: ['hold-me'] })] : []
      const facts = prFacts(snap, closedIssues, policy, NOW)
      const records = name === 'a record for this head sha already exists' ? [rec('', 'auto-merge', { key: 'def456' })] : []
      const out = run_({ rows: [row(snap.key, facts, null)], prs: [snap], automation: records })
      expect(out, name).toEqual(merges ? [mergedAction(snap)] : [])
    }
    // A record for an older sha does not block the new sha.
    const fresh = autoPr({ createdAt: ago(7 * 60 * MIN), headSha: 'def456' })
    expect(run_({ rows: [autoRow(fresh)], prs: [fresh], automation: [rec('', 'auto-merge', { key: 'abc123' })] })).toEqual([mergedAction(fresh)])
  })

  it('two green PRs in one repo merge oldest first, one per tick', () => {
    const older = autoPr({ key: 'pr:o/r#3', number: 3, createdAt: ago(8 * 60 * MIN), headSha: 'oldsha' })
    const newer = autoPr({ key: 'pr:o/r#12', number: 12, createdAt: ago(7 * 60 * MIN), headSha: 'newsha' })
    const out = run_({ rows: [autoRow(older), autoRow(newer)], prs: [older, newer] })
    expect(out).toEqual([mergedAction(older)])
    // The second merges on the next tick, after the first has landed.
    const landed = [rec('', 'auto-merge', { key: 'oldsha' })]
    expect(run_({ rows: [autoRow(older), autoRow(newer)], prs: [newer], automation: landed })).toEqual([mergedAction(newer)])
  })

  describe('overlap order (#1607)', () => {
    const b = autoPr({ key: 'pr:o/r#3', number: 3, createdAt: ago(9 * 60 * MIN), headSha: 'bsha', files: ['src/b.ts', 'src/shared-ab.ts'] })
    const c = autoPr({ key: 'pr:o/r#4', number: 4, createdAt: ago(8 * 60 * MIN), headSha: 'csha', files: ['src/c.ts', 'src/shared-ac.ts'] })
    const a = autoPr({ key: 'pr:o/r#12', number: 12, createdAt: ago(7 * 60 * MIN), headSha: 'asha', files: ['src/shared-ab.ts', 'src/shared-ac.ts'] })

    it('merges the PR that shares files with the most other open PRs first, ahead of an older PR', () => {
      const out = run_({ rows: [autoRow(b), autoRow(c), autoRow(a)], prs: [b, c, a] })
      expect(out).toEqual([mergedAction(a)])
    })

    it('counts an open PR that is not a merge candidate', () => {
      const checking = { ...c, checks: 'pending' as const }
      const out = run_({ rows: [autoRow(b), autoRow(a)], prs: [b, checking, a] })
      expect(out).toEqual([mergedAction(a)])
    })

    it('falls back to oldest first when candidates share files with the same number of open PRs', () => {
      const x = autoPr({ key: 'pr:o/r#5', number: 5, createdAt: ago(8 * 60 * MIN), headSha: 'xsha', files: ['src/x.ts'] })
      const y = autoPr({ key: 'pr:o/r#6', number: 6, createdAt: ago(7 * 60 * MIN), headSha: 'ysha', files: ['src/y.ts'] })
      expect(run_({ rows: [autoRow(y), autoRow(x)], prs: [y, x] })).toEqual([mergedAction(x)])
      const x2 = { ...x, files: ['src/z.ts'] }
      const y2 = { ...y, files: ['src/z.ts'] }
      expect(run_({ rows: [autoRow(y2), autoRow(x2)], prs: [y2, x2] })).toEqual([mergedAction(x2)])
    })

    it('counts no overlap with a PR in another repo or on another base branch', () => {
      const otherRepo = autoPr({ key: 'pr:o/other#7', number: 7, repo: 'o/other', createdAt: ago(9 * 60 * MIN), headSha: 'osha', files: ['src/shared-ab.ts', 'src/shared-ac.ts'] })
      const otherBase = autoPr({ key: 'pr:o/r#8', number: 8, baseRef: 'main', createdAt: ago(9 * 60 * MIN), headSha: 'msha', files: ['src/shared-ab.ts', 'src/shared-ac.ts'] })
      const out = run_({ rows: [autoRow(b), autoRow(a)], prs: [b, a, otherRepo, otherBase] })
      expect(out).toEqual([mergedAction(b)])
    })

    it('the decision for a held-back PR names the PR that goes first and its overlap', () => {
      const explained = explainDue({ rows: [autoRow(b), autoRow(c), autoRow(a)], bound: new Map(), allThreads: new Map(), launches: [], automation: [], prs: [b, c, a], issues: [], budgets: DEFAULT_BUDGETS, now: NOW })
      const queued = explained.decisions.find((d) => d.rule === 'auto-merge' && d.reason.includes('#12 merges first'))
      expect(queued?.reason).toContain('shares files with 2 open PRs')
    })
  })

  it('one per repo per tick: two repos each get their oldest', () => {
    const a = autoPr({ key: 'pr:o/r#3', number: 3, createdAt: ago(8 * 60 * MIN), headSha: 'asha' })
    const b = autoPr({ key: 'pr:o/other#4', number: 4, repo: 'o/other', createdAt: ago(7.5 * 60 * MIN), headSha: 'bsha' })
    const out = run_({ rows: [autoRow(a), autoRow(b)], prs: [a, b] })
    expect(out).toEqual([mergedAction(b), mergedAction(a)])
  })

  it('a stacked PR waits for its base PR to merge', () => {
    const base = autoPr({ key: 'pr:o/r#3', number: 3, headRef: 'feature/3', createdAt: ago(7 * 60 * MIN), headSha: 'basesha' })
    const stacked = autoPr({ key: 'pr:o/r#12', number: 12, baseRef: 'feature/3', createdAt: ago(8 * 60 * MIN), headSha: 'stacksha' })
    // The stacked PR is older but stacks on the base PR: the lane merges the base first.
    expect(run_({ rows: [autoRow(stacked), autoRow(base)], prs: [stacked, base] })).toEqual([mergedAction(base)])
  })

  it('a stacked PR whose base is a merged PR ref is eligible', () => {
    const stacked = autoPr({ key: 'pr:o/r#12', number: 12, baseRef: 'feature/3', createdAt: ago(8 * 60 * MIN) })
    expect(run_({ rows: [autoRow(stacked)], prs: [stacked] })).toEqual([mergedAction(stacked)])
  })

  it('a queued row reads its reason in the decisions', () => {
    const older = autoPr({ key: 'pr:o/r#3', number: 3, createdAt: ago(8 * 60 * MIN) })
    const newer = autoPr({ key: 'pr:o/r#12', number: 12, createdAt: ago(7 * 60 * MIN) })
    const explained = explainDue({
      rows: [autoRow(older), autoRow(newer)],
      bound: new Map(),
      allThreads: new Map(),
      launches: [],
      automation: [],
      prs: [older, newer],
      issues: [],
      budgets: DEFAULT_BUDGETS,
      now: NOW,
    })
    const queued = explained.decisions.find((d) => d.rule === 'auto-merge' && d.reason.includes('one merge per repo'))
    expect(queued?.verdict).toBe('skipped')
    expect(queued?.reason).toContain('one merge per repo')
  })
})

describe('one action per thread, in priority order', () => {
  it('settle-on-done beats settle-superseded, goal, wake, and nudge', () => {
    const t = thread({ threadId: threadIdFor(STORY, 'old'), createdAt: ago(60 * MIN), messages: [msg({ text: 'GOAL: x\nWAITING ON CHECKS: #12 (monitor)' })] })
    const n = thread({ threadId: threadIdFor(STORY, 'new'), createdAt: ago(10 * MIN), runs: [run('running')] })
    const out = run_({
      threads: [t, n],
      bound: [[STORY, [n, t]]],
      rows: [row(STORY, closedStory, ended(t, { kind: 'waiting-on', pr: { repo: 'o/r', number: 12, url: '' }, text: '#12', wait: { kind: 'checks', pr: { repo: 'o/r', number: 12, url: '' } } }))],
      prs: [pr()],
    })
    expect(out.filter((a) => 'threadId' in a && a.threadId === t.threadId)).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
  })

  it('settle-superseded beats goal and nudge', () => {
    const o = thread({ threadId: threadIdFor(STORY, 'old'), createdAt: ago(60 * MIN), messages: [msg({ text: 'GOAL: x' })] })
    const n = thread({ threadId: threadIdFor(STORY, 'new'), createdAt: ago(10 * MIN), runs: [run('running')] })
    const out = run_({ threads: [o, n], bound: [[STORY, [n, o]]], rows: [row(STORY, readyStory, ended(o, { kind: 'silent' }))] })
    expect(out).toEqual([{ rule: 'settle-superseded', threadId: o.threadId, subject: STORY }])
  })

  it('goal beats wake and nudge', () => {
    const t = thread({ messages: [msg({ text: 'GOAL: x' })] })
    const out = run_({
      threads: [t],
      rows: [row(STORY, readyStory, ended(t, { kind: 'waiting-on', pr: { repo: 'o/r', number: 12, url: '' }, text: '#12', wait: { kind: 'checks', pr: { repo: 'o/r', number: 12, url: '' } } }))],
      prs: [pr()],
    })
    expect(out).toMatchObject([{ rule: 'goal' }])
  })

  it('wake is the only action for a waiting-on thread; nudge needs silent', () => {
    const t = thread()
    const out = run_({
      threads: [t],
      rows: [row(STORY, readyStory, ended(t, { kind: 'waiting-on', pr: { repo: 'o/r', number: 12, url: '' }, text: '#12', wait: { kind: 'checks', pr: { repo: 'o/r', number: 12, url: '' } } }))],
      prs: [pr()],
    })
    expect(out).toMatchObject([{ rule: 'wake' }])
  })

  it('a thread bound to a story and its PR gets one action', () => {
    const t = thread()
    const out = run_({
      threads: [t],
      rows: [row(PR, readyStory, ended(t, { kind: 'silent' })), row(STORY, readyStory, ended(t, { kind: 'silent' }))],
    })
    expect(out).toEqual([{ rule: 'nudge', threadId: t.threadId, subject: PR, count: 1, fingerprint: expect.any(String) }])
  })

  it('the higher-priority rule wins across subjects', () => {
    const t = thread()
    const out = run_({
      threads: [t],
      rows: [row(PR, readyStory, ended(t, { kind: 'silent' })), row(STORY, closedStory, ended(t, { kind: 'silent' }))],
    })
    expect(out).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: STORY }])
  })

  it('two threads each get their own action', () => {
    const a = thread()
    const b = thread()
    const out = run_({
      threads: [a, b],
      rows: [row(STORY, readyStory, ended(a, { kind: 'silent' })), row('story:o/r#2', readyStory, ended(b, { kind: 'silent' }))],
    })
    expect(out.map((x) => x.subject)).toEqual([STORY, 'story:o/r#2'])
  })
})

describe('output order', () => {
  it('sorts by subject, then by rule', () => {
    const a = thread()
    const b = thread()
    const out = run_({
      threads: [a, b],
      rows: [
        row('story:o/r#2', readyStory, ended(b, { kind: 'silent' })),
        row(PR, { kind: 'auto', mergesAt: ago(MIN) }, ended(a, { kind: 'silent' })),
        row('pr:o/r#3', { kind: 'auto', mergesAt: ago(MIN) }, null),
      ],
      prs: [pr(), pr({ key: 'pr:o/r#3', number: 3 })],
    })
    expect(out.map((x) => `${x.subject} ${x.rule}`)).toEqual([
      'pr:o/r#12 nudge',
      'pr:o/r#3 auto-merge',
      'story:o/r#2 nudge',
    ])
  })

  it('returns an empty list with nothing due', () => {
    expect(run_({})).toEqual([])
  })

  // #1013: explainDue answers "why didn't this fire" without reading the rule by hand.
  describe('explainDue', () => {
    const explain = (s: Setup, now = NOW) => explainDue({
      rows: s.rows ?? [],
      bound: new Map(s.bound ?? []),
      allThreads: new Map((s.threads ?? []).map((t) => [t.threadId, t])),
      launches: s.launches ?? [],
      automation: s.automation ?? [],
      prs: s.prs ?? [],
      issues: s.issues ?? [],
      budgets: DEFAULT_BUDGETS,
      now,
    })

    it('returns exactly the actions due() returns', () => {
      const a = thread()
      const b = thread()
      const s: Setup = {
        threads: [a, b],
        bound: [[STORY, [a]], ['story:o/r#2', [b]]],
        rows: [row(STORY, readyStory, ended(a, { kind: 'silent' })), row('story:o/r#2', readyStory, ended(b, { kind: 'silent' }))],
        issues: [issueFacts('o/r', 1), issueFacts('o/r', 2)],
      }
      expect(explain(s).actions).toEqual(run_(s))
    })

    it('says settle-untyped was refused because the ending is james', () => {
      const t = thread({ messages: [msg()] })
      const out = explain({
        threads: [t],
        bound: [[STORY, [t]]],
        rows: [row(STORY, readyStory, ended(t, { kind: 'waiting-on', pr: null, text: 'James: apply the stack', wait: { kind: 'james' } }))],
        issues: [issueFacts('o/r', 1)],
      })
      expect(out.decisions).toContainEqual(expect.objectContaining({ rule: 'settle-untyped', verdict: 'skipped', reason: expect.stringContaining('james') }))
      expect(out.actions).toEqual([])
    })

    it('marks the rule that is due, and names why settle-untyped is not', () => {
      const t = thread({ messages: [msg()] })
      const out = explain({
        threads: [t],
        bound: [[STORY, [t]]],
        rows: [row(STORY, readyStory, ended(t, { kind: 'silent' }))],
        issues: [issueFacts('o/r', 1)],
      })
      expect(out.decisions).toContainEqual(expect.objectContaining({ rule: 'nudge', verdict: 'due' }))
      expect(out.decisions).toContainEqual(expect.objectContaining({ rule: 'settle-untyped', verdict: 'skipped', reason: expect.stringContaining('no nudge has been sent') }))
      expect(out.actions.map((a) => a.rule)).toEqual(['nudge'])
    })

    it('reports a thread with no bound row as not bound rather than guessing', () => {
      const t = thread({ threadId: 'hand-1' })
      const out = explain({ threads: [t], issues: [issueFacts('o/r', 1)] })
      expect(out.decisions).toContainEqual(expect.objectContaining({ threadId: 'hand-1', rule: 'no-row', verdict: 'skipped', reason: 'not bound to a subject' }))
    })
  })
})

// docketship#4857: "Says done", "closing stories closed: close or reopen" and passing epic-verification cards settle on their own. On 2026-11-29 about 30 such cards waited on the owner.
const launched = (t: ThreadFacts, kind: LaunchRecord['kind'], subjectKey: SubjectKey, createdAt = ago(30 * MIN)): LaunchRecord => ({
  threadId: t.threadId, subjectKey, kind, commandId: 'c', attempts: 1, branch: 'b', createdAt, attemptedAt: createdAt, sentAt: createdAt, step: 'thread', errorCode: null, errorText: null, dismissedAt: null,
})
const repoPolicyOf = (over: Partial<RepoPolicy> = {}): PolicySnapshot => ({ repos: { 'o/r': { ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: true, ...over } } })
const ofRule = (actions: AutomationAction[], rule: AutomationAction['rule']): AutomationAction[] => actions.filter((a) => a.rule === rule)

describe('a done thread on a green PR with no review hold settles (docketship#4857)', () => {
  const DONE = 'The PR is green.\nYOU CAN SETTLE THIS ISSUE NOW.'
  const doneThread = (over: Partial<ThreadFacts> = {}): ThreadFacts => thread({ threadId: threadIdFor(PR, `u${++seq}`), messages: [msg({ role: 'assistant', text: DONE })], ...over })
  const unseenDone = (t: ThreadFacts): Work => ({ ...ended(t, { kind: 'claims-done' }), unseen: true }) as Work

  it.each<[string, Facts]>([
    ['auto', { kind: 'auto', mergesAt: ago(-MIN) }],
    ['mergeable', { kind: 'mergeable' }],
    ['closing-closed', { kind: 'closing-closed', closed: [{ ref: 'o/r#1', reason: 'COMPLETED', at: ago(MIN) }] }],
  ])('settles a dk. thread that names the PR row, with no launch record, on a %s PR', (_name, facts) => {
    const t = doneThread()
    expect(run_({ threads: [t], rows: [row(PR, facts, unseenDone(t))] })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: PR }])
  })

  it.each(['thread', 'discuss', 'unblock', 'answer'] as const)('settles a thread the %s launch started on the green PR row', (kind) => {
    const t = thread()
    expect(run_({ threads: [t], launches: [launched(t, kind, PR)], rows: [row(PR, { kind: 'mergeable' }, unseenDone(t))] })).toEqual([{ rule: 'settle-on-done', threadId: t.threadId, subject: PR }])
  })

  it.each<[string, Facts]>([
    ['a review hold', { kind: 'needs-review', holds: ['needs-review label'] }],
    ['a merge_hold match', { kind: 'needs-review', holds: ['touches infra/**'] }],
    ['red checks', { kind: 'red', why: ['checks'] }],
    ['running checks', { kind: 'checking' }],
  ])('keeps the card of a PR row with %s', (_name, facts) => {
    const t = doneThread()
    expect(run_({ threads: [t], rows: [row(PR, facts, unseenDone(t))] })).toEqual([])
  })

  it('keeps the card of a thread that ended on an open question', () => {
    const t = doneThread()
    expect(ofRule(run_({ threads: [t], rows: [row(PR, { kind: 'mergeable' }, ended(t, { kind: 'question', text: 'Which one?' } as Ending))] }), 'settle-on-done')).toEqual([])
  })

  it('keeps a hand thread, which no launch record or dk. id ties to the PR', () => {
    const t = thread()
    expect(run_({ threads: [t], rows: [row(PR, { kind: 'mergeable' }, unseenDone(t))] })).toEqual([])
  })

  it.each<[string, SubjectKey, Partial<PrSnapshot>, Partial<IssueFacts>]>([
    ['a story row in review', STORY, { closes: [STORY] }, { closingPrs: [{ repo: 'o/r', number: 12, url: 'https://github.com/o/r/pull/12' }] }],
    ['a PR row', PR, { closes: [STORY] }, {}],
  ])('moves %s out of needs-you once the settle lands', (_name, subject, snap, over) => {
    const t = thread({ threadId: threadIdFor(subject, 'u-row'), messages: [msg({ role: 'assistant', text: DONE, createdAt: ago(5 * MIN) })], branch: 'story/1-x' })
    const github = { issues: [issueFacts('o/r', 1, over)], prs: [pr(snap)], envs: [], problem: null }
    const derive = (threads: ThreadFacts[]): Row => {
      const found = deriveRows({ github, t3: { threads, problem: null }, ledger: { launches: [], adopted: {}, snoozes: [], automation: [] }, policy: repoPolicyOf() }, NOW).rows.find((r) => r.key === subject)
      if (found === undefined) throw new Error(`no row ${subject}`)
      return found
    }
    const before = derive([t])
    expect(before.presentation.section).toBe('needs-you')
    expect(run_({ threads: [t], bound: [[subject, [t]]], rows: [before], prs: github.prs, issues: github.issues })).toContainEqual({ rule: 'settle-on-done', threadId: t.threadId, subject })
    expect(derive([{ ...t, settledAt: ago(0) }]).presentation.section).not.toBe('needs-you')
  })
})

describe('close-superseded: an open PR whose stories another merged PR closed (docketship#4857)', () => {
  const closed = (over: Partial<IssueFacts> = {}): IssueFacts => issueFacts('o/r', 1, { state: 'closed', stateReason: 'COMPLETED', closedAt: ago(60 * MIN), ...over })
  const superseded = (over: { pr?: Partial<PrSnapshot>; issue?: Partial<IssueFacts>; policy?: Partial<RepoPolicy> | null; work?: (t: ThreadFacts) => Work; automation?: AutomationRecord[]; launches?: LaunchRecord[] } = {}): AutomationAction[] => {
    const issue = closed(over.issue)
    const snap = pr({ closes: [STORY], ...over.pr })
    const policy = over.policy === null ? undefined : repoPolicyOf(over.policy)
    const facts = prFacts(snap, [issue], policy?.repos['o/r'] ?? DEFAULT_REPO_POLICY, NOW)
    const t = thread()
    return ofRule(run_({ rows: [row(PR, facts, over.work?.(t) ?? null)], threads: over.work === undefined ? [] : [t], prs: [snap], issues: [issue], ...(policy === undefined ? {} : { policy }), ...(over.automation === undefined ? {} : { automation: over.automation }), ...(over.launches === undefined ? {} : { launches: over.launches }) }), 'close-superseded')
  }

  it('is due for an idle PR whose closing stories all closed as completed', () => {
    expect(superseded()).toEqual([{ rule: 'close-superseded', subject: PR, pr: { repo: 'o/r', number: 12, url: 'https://github.com/o/r/pull/12' }, stories: ['o/r#1'] }])
  })

  it.each<[string, Parameters<typeof superseded>[0]]>([
    ['a story closed as not planned', { issue: { stateReason: 'NOT_PLANNED' } }],
    ['a story still open', { issue: { state: 'open', stateReason: null, closedAt: null } }],
    ['a merge_hold path match', { pr: { files: ['infra/main.ts'] }, policy: { mergeHold: { hold: [], holdPaths: ['infra/**'], labels: [] } } }],
    ['a merge_hold pattern match', { pr: { title: 'chore: rotate the token' }, policy: { mergeHold: { hold: ['rotate'], holdPaths: [], labels: [] } } }],
    ['a merge_hold story label', { issue: { labels: ['hold-me'] }, policy: { mergeHold: { hold: [], holdPaths: [], labels: ['hold-me'] } } }],
    ['the needs-review label', { pr: { labels: ['needs-review'] } }],
    ['requested changes', { pr: { reviewDecision: 'CHANGES_REQUESTED' } }],
    ['a needs-decision label on the PR', { pr: { labels: ['needs-decision'] } }],
    ['a needs-decision label on the story', { issue: { labels: ['needs-decision'] } }],
    ['an unanswered post-merge question on the story', { issue: { closedAsks: ['Which window?'] } }],
    ['a develop -> main promotion', { pr: { baseRef: 'main', headRef: 'develop' } }],
    ['a Pipecraft promotion', { pr: { baseRef: 'main', headRef: 'pipecraft-promote/develop-to-main-1.2.0' } }],
    ["a PR on the repo's promotion branch", { pr: { baseRef: 'prod' }, policy: { promotionBranch: 'prod' } }],
    ["another person's PR", { pr: { author: 'someone-else', authorIsBot: false } }],
    ['a thread still working', { work: (t) => working(t) }],
    ['a thread that ended on a question', { work: (t) => ended(t, { kind: 'question', text: 'Close it?' } as Ending) }],
    ['one earlier close of this PR', { automation: [rec(PR, 'close-superseded')] }],
    ['no policy to read the holds from', { policy: null }],
  ])('keeps the card for %s', (_name, over) => {
    expect(superseded(over)).toEqual([])
  })

  it("closes a bot's PR and the owner's PR", () => {
    expect(superseded({ pr: { author: 'app/docketship', authorIsBot: true } })).toHaveLength(1)
    expect(superseded({ pr: { author: 'Example-Owner', authorIsBot: false } })).toHaveLength(1)
  })

  it('keeps the card when one of two closing stories is missing from the snapshot', () => {
    const issue = closed()
    const snap = pr({ closes: [STORY, 'story:o/r#2'] })
    const facts: Facts = { kind: 'closing-closed', closed: [{ ref: 'o/r#1', reason: 'COMPLETED', at: null }] }
    expect(ofRule(run_({ rows: [row(PR, facts, null)], prs: [snap], issues: [issue], policy: repoPolicyOf() }), 'close-superseded')).toEqual([])
  })
})

describe('close-epic after a passing verification run (docketship#4857)', () => {
  const EPIC = 'epic:o/r#10' as SubjectKey
  const child = (n: number, over: Partial<IssueFacts> = {}): IssueFacts => issueFacts('o/r', n, { state: 'closed', stateReason: 'completed', closedAt: ago(60 * MIN), ...over })
  const epicDone = (line: string, over: { facts?: Facts; children?: IssueFacts[]; launch?: LaunchRecord['kind'] | null; launchedAt?: string; ending?: Ending; rule?: 'close-epic' | 'settle-superseded'; automation?: AutomationRecord[] } = {}): AutomationAction[] => {
    const t = thread({ threadId: threadIdFor(EPIC, 'verify'), messages: [msg({ role: 'assistant', text: line })] })
    const children = over.children ?? [child(2), child(3)]
    const epic = issueFacts('o/r', 10, { key: EPIC, kind: 'epic', children: children.map((c) => ({ ref: `o/r#${c.number}`, state: c.state })) })
    const facts: Facts = over.facts ?? { kind: 'needs-owner', need: 'verify', detail: '2 stories closed', autoClose: true }
    const ending = over.ending ?? classifyEnding(t, t.runs[0]!, { nudgeCapReached: false })
    const verifyRow: Row = { ...row(EPIC, facts, ended(t, ending)), kind: 'epic' }
    const launches = over.launch === null ? [] : [launched(t, over.launch ?? 'verify', EPIC, over.launchedAt ?? ago(30 * MIN))]
    return ofRule(run_({ threads: [t], bound: [[EPIC, [t]]], rows: [verifyRow], issues: [epic, ...children], launches, ...(over.automation === undefined ? {} : { automation: over.automation }) }), over.rule ?? 'close-epic')
  }
  const settledStale = (over: Parameters<typeof epicDone>[1] = {}): AutomationAction[] => epicDone(PASSED, { rule: 'settle-superseded', ...over })
  const PASSED = 'Every item holds.\nWAITING ON OWNER: epic verification passed (docketship closes the epic unless a hold keeps it for the owner)'
  const LEGACY = 'Every item holds.\nWAITING ON OWNER: review the epic verification and decide whether to close it (the owner owns epic closure)'

  it.each([PASSED, LEGACY])('closes the epic when its verify thread ends on %j', (line) => {
    expect(epicDone(line)).toEqual([{ rule: 'close-epic', subject: EPIC, reason: 'completed', stories: [expect.objectContaining({ ref: 'o/r#2' }), expect.objectContaining({ ref: 'o/r#3' })] }])
  })

  it('keeps the card of an epic a hold keeps for the owner', () => {
    expect(epicDone(PASSED, { facts: { kind: 'needs-owner', need: 'verify', detail: 'held for the owner: the epic has an unaccepted owner: Done-when item' } })).toEqual([])
  })

  it.each<[string, string]>([
    ['another question for the owner', 'WAITING ON OWNER: close #10, or name what else Claude should stop'],
    ['filed gap stories', 'Two gaps are filed.\nWAITING ON #children'],
    ['no readable verdict', 'I read the Done-when.'],
  ])('keeps the card when the verify thread ends with %s', (_name, line) => {
    expect(epicDone(line)).toEqual([])
  })

  it('keeps the card when the verify run errored', () => {
    expect(epicDone(PASSED, { ending: { kind: 'errored', status: 'failed' } })).toEqual([])
  })

  it("closes no epic whose verification has not run: a thread that is no verify launch says the line", () => {
    expect(epicDone(PASSED, { launch: 'thread' })).toEqual([])
    expect(epicDone(PASSED, { launch: null })).toEqual([])
  })

  it('closes no epic whose verify thread launched before the last story closed', () => {
    expect(epicDone(PASSED, { launchedAt: ago(90 * MIN) })).toEqual([])
  })

  it('closes no idle epic whose stories are all closed and that no verify run passed', () => {
    const children = [child(2), child(3)]
    const epic = issueFacts('o/r', 10, { key: EPIC, kind: 'epic', children: children.map((c) => ({ ref: `o/r#${c.number}`, state: c.state })) })
    const idle: Row = { ...row(EPIC, { kind: 'needs-owner', need: 'verify', detail: '2 stories closed', autoClose: true }, null), kind: 'epic' }
    expect(ofRule(run_({ rows: [idle], issues: [epic, ...children] }), 'close-epic')).toEqual([])
  })

  it('closes no epic with an open story', () => {
    expect(epicDone(PASSED, { children: [child(2), child(3, { state: 'open', stateReason: null, closedAt: null })] })).toEqual([])
  })

  // docketship#292: the stale verify thread holds the epic row, so no fresh verify run can launch until it settles.
  it('settles the passing verify thread once a story closed after the run launched', () => {
    expect(settledStale({ launchedAt: ago(90 * MIN) })).toEqual([{ rule: 'settle-superseded', threadId: threadIdFor(EPIC, 'verify'), subject: EPIC }])
  })

  it('settles the passing verify thread when a story under the epic is open', () => {
    expect(settledStale({ children: [child(2), child(3, { state: 'open', stateReason: null, closedAt: null })] })).toEqual([{ rule: 'settle-superseded', threadId: threadIdFor(EPIC, 'verify'), subject: EPIC }])
  })

  it('settles nothing when every story closed before the passing verify run launched', () => {
    expect(settledStale()).toEqual([])
  })

  it('settles nothing when the verify thread did not end on a passing line, or is no verify launch', () => {
    expect(epicDone('WAITING ON OWNER: close #10, or name what else Claude should stop', { rule: 'settle-superseded', launchedAt: ago(90 * MIN) })).toEqual([])
    expect(settledStale({ launchedAt: ago(90 * MIN), launch: 'thread' })).toEqual([])
  })

  it('settles the stale verify thread once', () => {
    const spent = rec(threadIdFor(EPIC, 'verify'), 'settle-superseded')
    expect(settledStale({ launchedAt: ago(90 * MIN), automation: [spent] })).toEqual([])
  })
})

describe('ended-answer: auto-reply with recommendation on ended non-owner-only story threads', () => {
  const autostartPolicy = { repos: { 'o/r': { ...DEFAULT_REPO_POLICY, autostart: { max: 3, labels: [] } } } }
  const waitEnding = (over: Partial<Extract<Ending, { kind: 'waiting-on' }>> = {}): Ending => ({
    kind: 'waiting-on',
    pr: null,
    wait: { kind: OWNER_WAIT },
    text: 'Which retry backoff should the client use, 1 s or 2 s?',
    recommendation: 'Use 2 s backoff, because the hub already retries at 1 s.',
    ...over,
  })

  it('nudges a gated open story thread with its recommendation when the wait is not owner-only', () => {
    const t = thread({ messages: [msg({ id: 'm1', role: 'assistant', text: 'WAITING ON OWNER: Which retry backoff should the client use, 1 s or 2 s?' })] })
    const r = row(STORY, { kind: 'needs-owner', need: 'answer', detail: 'Which retry backoff?' }, ended(t, waitEnding()))
    const actions = ofRule(run_({ rows: [r], threads: [t], bound: [[STORY, [t]]], issues: [issueFacts('o/r', 1)], policy: autostartPolicy }), 'nudge')
    expect(actions).toHaveLength(1)
    expect(actions[0]).toMatchObject({ rule: 'nudge', threadId: t.threadId, subject: STORY, messageId: 'm1' })
    expect((actions[0] as { text?: string }).text).toContain('Use 2 s backoff')
  })

  it('does not auto-reply on an epic, on a non-autostart repo, or when the question is owner-only', () => {
    const t = thread({ messages: [msg({ id: 'm1', role: 'assistant', text: 'WAITING ON OWNER: Which retry backoff?' })] })
    const epicRow: Row = { ...row('epic:o/r#10' as SubjectKey, { kind: 'needs-owner', need: 'answer', detail: 'Which retry backoff?' }, ended(t, waitEnding())), kind: 'epic' }
    expect(ofRule(run_({ rows: [epicRow], threads: [t], bound: [['epic:o/r#10' as SubjectKey, [t]]], issues: [issueFacts('o/r', 10, { key: 'epic:o/r#10' as SubjectKey, kind: 'epic' })], policy: autostartPolicy }), 'nudge')).toEqual([])

    const storyRow = row(STORY, { kind: 'needs-owner', need: 'answer', detail: 'Which retry backoff?' }, ended(t, waitEnding()))
    expect(ofRule(run_({ rows: [storyRow], threads: [t], bound: [[STORY, [t]]], issues: [issueFacts('o/r', 1)], policy: { repos: { 'o/r': DEFAULT_REPO_POLICY } } }), 'nudge')).toEqual([])

    const ownerOnlyRow = row(STORY, { kind: 'needs-owner', need: 'answer', detail: 'Rotate secret?' }, ended(t, waitEnding({ text: 'Rotate the GITHUB_TOKEN secret now?', recommendation: 'Rotate it.' })))
    expect(ofRule(run_({ rows: [ownerOnlyRow], threads: [t], bound: [[STORY, [t]]], issues: [issueFacts('o/r', 1)], policy: autostartPolicy }), 'nudge')).toEqual([])
  })

  it('sends the recommendation reply at most once per assistant message', () => {
    const t = thread({ messages: [msg({ id: 'm1', role: 'assistant', text: 'WAITING ON OWNER: Which retry backoff?' })] })
    const r = row(STORY, { kind: 'needs-owner', need: 'answer', detail: 'Which retry backoff?' }, ended(t, waitEnding()))
    const sent = rec(t.threadId, 'nudge', { key: 'm1', status: 'sent' })
    expect(ofRule(run_({ rows: [r], threads: [t], bound: [[STORY, [t]]], issues: [issueFacts('o/r', 1)], policy: autostartPolicy, automation: [sent] }), 'nudge')).toEqual([])
  })
})
