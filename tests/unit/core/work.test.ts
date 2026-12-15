import { describe, expect, it } from 'vitest'
import {
  DEFAULT_BUDGETS,
  DEFAULT_REPO_POLICY,
  type AutomationRecord,
  type LaunchRecord,
  type LedgerSnapshot,
  type MessageFacts,
  type Report,
  type RunFacts,
  type RunStatus,
  type SourceProblem,
  type SubjectKey,
  type SubagentFacts,
  type ThreadFacts,
  type Work,
} from '../../../src/core/model.js'
import {
  activeRun,
  bind,
  classifyEnding,
  currentThread,
  lastActivityAt,
  nudgeCount,
  subjectOf,
  threadIdFor,
  work,
  type WorkInput,
} from '../../../src/core/work.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const SUBJECT: SubjectKey = 'story:o/r#1'
const MIN = 60_000

const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString()

let seq = 0
function msg(over: Partial<MessageFacts> = {}): MessageFacts {
  seq += 1
  return { id: `m${seq}`, role: 'assistant', createdAt: ago(MIN), text: 'hello', streaming: false, createdBy: null, ...over }
}
function run(status: RunStatus, ordinal = 1, over: Partial<RunFacts> = {}): RunFacts {
  return { status, ordinal, requestedAt: ago(5 * MIN), runId: null, ...over }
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
    lastVisitedAt: ago(0),
    branch: null,
    relationshipToParent: null,
    parentThreadId: null,
    pullRequests: [],
    runs: [],
    messages: [],
    openUserInput: null,
    subagents: [],
    ...over,
  }
}
function launch(over: Partial<LaunchRecord> = {}): LaunchRecord {
  seq += 1
  return {
    threadId: `dk.x.${seq}`,
    subjectKey: SUBJECT,
    kind: 'start',
    commandId: `c${seq}`,
    attempts: 1,
    branch: null,
    createdAt: ago(10_000),
    attemptedAt: ago(10_000),
    sentAt: null,
    step: 'worktree',
    errorCode: null,
    errorText: null,
    dismissedAt: null,
    ...over,
  }
}
function nudge(threadId: string, at: string): AutomationRecord {
  return { threadId, rule: 'nudge', key: null, value: null, at }
}
function ledger(over: Partial<LedgerSnapshot> = {}): LedgerSnapshot {
  return { launches: [], adopted: {}, snoozes: [], automation: [], ...over }
}
function input(bound: ThreadFacts[], over: Partial<WorkInput> = {}): WorkInput {
  const allThreads = new Map<string, ThreadFacts>(bound.map((t) => [t.threadId, t]))
  return {
    subject: SUBJECT,
    bound,
    allThreads,
    launches: [],
    automation: [],
    budgets: DEFAULT_BUDGETS,
    policy: DEFAULT_REPO_POLICY,
    t3Problem: null,
    now: NOW,
    ...over,
  }
}

describe('threadIdFor and subjectOf', () => {
  it('builds dk.<base64url>.<uuid>', () => {
    expect(threadIdFor('story:a/b#1', 'u-1')).toBe('dk.c3Rvcnk6YS9iIzE.u-1')
    expect(threadIdFor('pr:o/r#7', 'u-1')).toBe('dk.cHI6by9yIzc.u-1')
  })

  it.each([
    'story:owner/repo#12',
    'env:owner/repo@feature/x#y',
    'pr:ö/ü#3',
    'epic:owner/rëpo#9',
    'story:o/r#1 @ 日本語 🚀',
    'story:o/r#?&=+/~',
  ])('round-trips %s', (subject) => {
    const id = threadIdFor(subject, '123e4567-e89b-12d3-a456-426614174000')
    expect(id).toMatch(/^dk\.[A-Za-z0-9_-]+\.[0-9a-f-]+$/)
    expect(subjectOf(id)).toBe(subject)
  })

  it('round-trips subjects of every length mod 3', () => {
    for (let n = 0; n < 9; n++) {
      const subject = `story:${'a'.repeat(n)}/r#1`
      expect(subjectOf(threadIdFor(subject, 'u'))).toBe(subject)
    }
  })

  it('returns null for non-dk and malformed ids', () => {
    expect(subjectOf('abc')).toBeNull()
    expect(subjectOf('thread-123')).toBeNull()
    expect(subjectOf('dk.')).toBeNull()
    expect(subjectOf('dk.c3Rvcnk6YS9iIzE')).toBeNull()
    expect(subjectOf('dk..u')).toBeNull()
    expect(subjectOf('dk.c3Rvcnk6YS9iIzE.')).toBeNull()
    expect(subjectOf('dk.c3Rvcnk6YS9iIzE.u.extra')).toBeNull()
    expect(subjectOf('dk.c3Rvcnk6YS9i+zE.u')).toBeNull()
    expect(subjectOf('dk.c3Rvcnk6YS9iIzE=.u')).toBeNull()
    expect(subjectOf('dk.c.u')).toBeNull()
  })

  it('returns null when the payload is not UTF-8 or not a subject key', () => {
    expect(subjectOf('dk._w.u')).toBeNull() // lone 0xff byte
    expect(subjectOf(`dk.${'aGVsbG8'}.u`)).toBeNull() // "hello"
  })
})

describe('bind', () => {
  it('returns the map it built for the same thread objects and ledger arrays, even in a new list (#2787)', () => {
    const a = thread({ threadId: threadIdFor(SUBJECT, 'u1') })
    const b = thread({ pullRequests: [{ repo: 'o/r', number: 8, source: 'manual' }] })
    const l = ledger()
    const first = bind([a, b], l)
    expect(bind([a, b], l)).toBe(first)
    expect(bind([a, b], { ...l })).toBe(first)
    expect(first.get(SUBJECT)).toEqual([a])
    expect(first.get('pr:o/r#8')).toEqual([b])
  })

  it('binds again when a thread object, the thread list, the launches or the adopted map changes (#2787)', () => {
    const a = thread({ threadId: threadIdFor(SUBJECT, 'u1') })
    const l = ledger()
    const first = bind([a], l)
    const moved = { ...a, pullRequests: [{ repo: 'o/r', number: 9, source: 'manual' as const }] }
    expect(bind([moved], l).get('pr:o/r#9')).toEqual([moved])
    const c = thread({ threadId: 'plain-2' })
    expect(bind([a, c], ledger({ adopted: { 'plain-2': 'epic:o/r#5' } })).get('epic:o/r#5')).toEqual([c])
    const covering = launch({ threadId: 'plain-2', covers: ['story:o/r#6'] })
    const launches = [covering]
    expect(bind([a, c], ledger({ launches })).get('story:o/r#6')).toEqual([c])
    expect(bind([a], l)).toBe(first)
  })

  it('reads a launch appended to the same launches array (#2787)', () => {
    const c = thread({ threadId: 'plain-3' })
    const launches: LaunchRecord[] = []
    const l = ledger({ launches })
    expect(bind([c], l).size).toBe(0)
    launches.push(launch({ threadId: 'plain-3', covers: ['story:o/r#7'] }))
    expect(bind([c], l).get('story:o/r#7')).toEqual([c])
  })

  it('binds a dk. thread to the subject in its id', () => {
    const t = thread({ threadId: threadIdFor(SUBJECT, 'u1') })
    expect(bind([t], ledger()).get(SUBJECT)).toEqual([t])
  })

  it('binds a thread named in ledger.adopted', () => {
    const t = thread({ threadId: 'plain-1' })
    expect(bind([t], ledger({ adopted: { 'plain-1': 'epic:o/r#5' } })).get('epic:o/r#5')).toEqual([t])
  })

  it.each(['manual', 'created', 'agent', 'stack'] as const)('binds a PR row through a %s pullRequests link', (source) => {
    const t = thread({ pullRequests: [{ repo: 'o/r', number: 8, source }] })
    expect(bind([t], ledger()).get('pr:o/r#8')).toEqual([t])
  })

  it('does not bind through branch or stack-dismissed links', () => {
    const t = thread({
      pullRequests: [
        { repo: 'o/r', number: 8, source: 'branch' },
        { repo: 'o/r', number: 9, source: 'stack-dismissed' },
      ],
    })
    expect(bind([t], ledger()).size).toBe(0)
  })

  it('binds one thread to every subject a rule names, once each', () => {
    const t = thread({
      threadId: threadIdFor(SUBJECT, 'u1'),
      pullRequests: [
        { repo: 'o/r', number: 8, source: 'manual' },
        { repo: 'o/r', number: 8, source: 'agent' },
      ],
    })
    const map = bind([t], ledger({ adopted: { [t.threadId]: SUBJECT } }))
    expect(map.get(SUBJECT)).toEqual([t])
    expect(map.get('pr:o/r#8')).toEqual([t])
  })

  it('never binds a subagent thread', () => {
    const t = thread({
      threadId: threadIdFor(SUBJECT, 'u1'),
      relationshipToParent: 'subagent',
      pullRequests: [{ repo: 'o/r', number: 8, source: 'manual' }],
    })
    expect(bind([t], ledger({ adopted: { [t.threadId]: SUBJECT } })).size).toBe(0)
  })

  it('lists threads newest first by createdAt', () => {
    const a = thread({ threadId: threadIdFor(SUBJECT, 'a'), createdAt: ago(30 * MIN) })
    const b = thread({ threadId: threadIdFor(SUBJECT, 'b'), createdAt: ago(10 * MIN) })
    const c = thread({ threadId: threadIdFor(SUBJECT, 'c'), createdAt: ago(20 * MIN) })
    expect(bind([a, b, c], ledger()).get(SUBJECT)).toEqual([b, c, a])
  })

  it('ignores a thread no rule names', () => {
    expect(bind([thread({ threadId: 'plain' })], ledger()).size).toBe(0)
  })
})

describe('currentThread', () => {
  it('returns the newest thread with no settledAt, archivedAt, or deletedAt', () => {
    const old = thread({ createdAt: ago(30 * MIN) })
    const settled = thread({ createdAt: ago(5 * MIN), settledAt: ago(MIN) })
    const archived = thread({ createdAt: ago(6 * MIN), archivedAt: ago(MIN) })
    const deleted = thread({ createdAt: ago(7 * MIN), deletedAt: ago(MIN) })
    const live = thread({ createdAt: ago(10 * MIN) })
    expect(currentThread([old, settled, archived, deleted, live])).toBe(live)
  })

  it('returns null with no threads or only closed ones', () => {
    expect(currentThread([])).toBeNull()
    expect(currentThread([thread({ settledAt: ago(MIN) })])).toBeNull()
  })
})

describe('activeRun', () => {
  it('returns the highest-ordinal run that is not queued', () => {
    const t = thread({ runs: [run('completed', 1), run('running', 3), run('queued', 4), run('failed', 2)] })
    expect(activeRun(t)?.ordinal).toBe(3)
  })

  it('returns the oldest queued run when every run is queued', () => {
    const t = thread({ runs: [run('queued', 5), run('queued', 3), run('queued', 4)] })
    expect(activeRun(t)?.ordinal).toBe(3)
  })

  it('returns null with no runs', () => {
    expect(activeRun(thread())).toBeNull()
  })
})

describe('lastActivityAt', () => {
  it('returns the newest message createdAt', () => {
    const t = thread({ messages: [msg({ createdAt: ago(3 * MIN) }), msg({ createdAt: ago(9 * MIN) })] })
    expect(lastActivityAt(t, new Map())).toBe(ago(3 * MIN))
  })

  it('falls back to updatedAt, then createdAt', () => {
    expect(lastActivityAt(thread({ updatedAt: ago(4 * MIN) }), new Map())).toBe(ago(4 * MIN))
    expect(lastActivityAt(thread({ updatedAt: '', createdAt: ago(8 * MIN) }), new Map())).toBe(ago(8 * MIN))
  })

  it('reads open subagent threads while any subagent is open', () => {
    const child = thread({ messages: [msg({ createdAt: ago(MIN) })] })
    const sub: SubagentFacts = { status: 'running', childThreadId: child.threadId }
    const parent = thread({ messages: [msg({ createdAt: ago(10 * MIN) })], subagents: [sub] })
    expect(lastActivityAt(parent, new Map([[child.threadId, child]]))).toBe(ago(MIN))
  })

  it('ignores child threads when every subagent is terminal', () => {
    const child = thread({ messages: [msg({ createdAt: ago(MIN) })] })
    const parent = thread({
      messages: [msg({ createdAt: ago(10 * MIN) })],
      subagents: (['completed', 'failed', 'cancelled', 'interrupted'] as const).map((status) => ({ status, childThreadId: child.threadId })),
    })
    expect(lastActivityAt(parent, new Map([[child.threadId, child]]))).toBe(ago(10 * MIN))
  })

  it('ignores an open subagent whose thread is not in byId', () => {
    const parent = thread({
      messages: [msg({ createdAt: ago(10 * MIN) })],
      subagents: [{ status: 'running', childThreadId: 'gone' }, { status: 'running', childThreadId: null }],
    })
    expect(lastActivityAt(parent, new Map())).toBe(ago(10 * MIN))
  })
})

describe('classifyEnding', () => {
  const done = run('completed')
  const classify = (t: ThreadFacts, cap = false, r: RunFacts | null = done) => classifyEnding(t, r, { nudgeCapReached: cap })
  const say = (text: string, over: Partial<MessageFacts> = {}) => thread({ messages: [msg({ text, ...over })] })

  it.each(['failed', 'interrupted', 'cancelled', 'rolled_back'] as const)('maps run status %s to errored', (status) => {
    expect(classify(say('WAITING ON CHECKS: #3 (monitor)'), false, run(status))).toEqual({ kind: 'errored', status })
  })

  describe('a run that failed on a provider quota error', () => {
    const failedWith = (error: string) => run('failed', 1, { error })
    it('reads the OpenRouter credit text as errored with reason quota on the openrouter lane', () => {
      const text = "This request requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 5854. To increase, visit https://openrouter.ai/workspaces/default/keys/abc and adjust the key's weekly limit"
      expect(classify(say('x'), false, failedWith(text))).toMatchObject({ kind: 'errored', status: 'failed', reason: 'quota', lane: 'openrouter' })
    })
    it('reads "Usage limit reached" as errored with reason quota on the openrouter lane', () => {
      expect(classify(say('x'), false, failedWith('Usage limit reached'))).toMatchObject({ kind: 'errored', reason: 'quota', lane: 'openrouter' })
    })
    it('reads the Claude weekly limit as errored with reason quota on the claude lane', () => {
      expect(classify(say('x'), false, failedWith("You've hit your weekly limit · resets 8am"))).toMatchObject({ kind: 'errored', reason: 'quota', lane: 'claude' })
    })
    it('leaves an error that is not a quota error as an errored ending that carries the reason (#1012)', () => {
      expect(classify(say('x'), false, failedWith('spawn ENOENT'))).toEqual({ kind: 'errored', status: 'failed', error: 'spawn ENOENT' })
    })

    it('a failed run with no recorded error keeps the plain ending', () => {
      expect(classify(say('x'), false, failedWith(''))).toEqual({ kind: 'errored', status: 'failed' })
    })
  })

  // docketship#822: 22 questions cancelled together at 05:14Z left their threads idle for 9 to 10 hours.
  describe('a thread whose newest user_input question was cancelled', () => {
    const cancelledUserInput = { text: 'Merge PR #502?', askedAt: ago(30 * MIN), cancelledAt: ago(10 * MIN) }
    const cancelled = (over: Partial<ThreadFacts> = {}) => thread({ cancelledUserInput, messages: [msg({ createdAt: ago(40 * MIN), text: 'Working on it.' })], ...over })

    it.each(['completed', 'interrupted'] as const)('reads a %s run as question-cancelled with the question text', (status) => {
      expect(classify(cancelled(), false, run(status, 1, { requestedAt: ago(45 * MIN) }))).toEqual({ kind: 'question-cancelled', text: 'Merge PR #502?' })
    })

    it('reads a run the cancel interrupted as question-cancelled, not errored', () => {
      expect(classify(cancelled(), false, run('interrupted', 1, { requestedAt: ago(45 * MIN) }))).toMatchObject({ kind: 'question-cancelled' })
    })

    it('reads as a normal ending once an assistant message follows the question', () => {
      const t = cancelled({ messages: [msg({ createdAt: ago(5 * MIN), text: 'Carrying on.' })] })
      expect(classify(t)).toEqual({ kind: 'silent' })
    })

    it('reads as a normal ending once a run was requested after the cancel', () => {
      const rerun = run('interrupted', 2, { requestedAt: ago(5 * MIN) })
      expect(classify(cancelled({ runs: [rerun] }), false, rerun)).toEqual({ kind: 'errored', status: 'interrupted' })
    })
  })

  describe('a thread whose worktree is gone', () => {
    const missingWorktree = { path: '/r/.worktrees/gone', checkedOutAt: '/r/.worktrees/911' }
    const gone = (over: Partial<ThreadFacts> = {}) => thread({ branch: 'story/911', missingWorktree, messages: [msg({ text: 'Done for now.' })], ...over })

    it('reads a failed run as worktree-missing in place of errored', () => {
      expect(classify(gone(), false, run('failed'))).toEqual({ kind: 'worktree-missing', path: '/r/.worktrees/gone', branch: 'story/911', checkedOutAt: '/r/.worktrees/911' })
    })

    it('reads an idle run (no ending line, with or without the nudge cap) as worktree-missing', () => {
      expect(classify(gone())).toMatchObject({ kind: 'worktree-missing' })
      expect(classify(gone(), true)).toMatchObject({ kind: 'worktree-missing' })
    })

    it('leaves a claimed-done ending alone', () => {
      expect(classify(thread({ missingWorktree, messages: [msg({ text: 'YOU CAN SETTLE THIS ISSUE NOW.' })] }))).toEqual({ kind: 'claims-done', source: 'prose' })
    })
  })

  it('reads WAITING ON CHECKS with a bare PR number as a checks wait', () => {
    const pr = { repo: '', number: 123, url: '' }
    expect(classify(say('Pushed.\nWAITING ON CHECKS: checks on #123 to go green (watch_pull_request)'))).toEqual({
      kind: 'waiting-on',
      pr,
      text: 'checks on #123 to go green (watch_pull_request)',
      wait: { kind: 'checks', pr },
      source: 'prose',
    })
  })

  it('reads WAITING ON CHECKS with a github PR url', () => {
    const pr = { repo: 'o/r', number: 45, url: 'https://github.com/o/r/pull/45' }
    expect(classify(say('WAITING ON CHECKS: https://github.com/o/r/pull/45 (monitor)'))).toMatchObject({ kind: 'waiting-on', pr, wait: { kind: 'checks', pr } })
  })

  it('reads WAITING ON CHECKS with no PR as pr null', () => {
    expect(classify(say('WAITING ON CHECKS: CI (checks finish)'))).toEqual({
      kind: 'waiting-on', pr: null, text: 'CI (checks finish)', wait: { kind: 'checks', pr: null }, source: 'prose',
    })
  })

  it('reads WAITING ON MERGE with a bare and a qualified ref', () => {
    expect(classify(say('WAITING ON MERGE #582: the parser story'))).toEqual({
      kind: 'waiting-on', pr: null, text: 'the parser story', wait: { kind: 'merge', ref: '#582', trigger: 'close' }, source: 'prose',
    })
    expect(classify(say('WAITING ON MERGE o/r#9: the schema change'))).toMatchObject({ wait: { kind: 'merge', ref: 'o/r#9' } })
  })

  it('reads issue or PR close waits from WAITING ON and MERGE lines, never from an after: line (#954)', () => {
    for (const text of ['WAITING ON #1411', 'WAITING ON #1411: the blocker', 'WAITING ON MERGE #1411']) {
      expect(classify(say(text))).toMatchObject({ kind: 'waiting-on', wait: { ref: '#1411', trigger: 'close' } })
    }
    expect(classify(say('after: #1411'))).not.toMatchObject({ kind: 'waiting-on' })
  })

  it('rejects checks explicitly naming none or another thread’s PR', () => {
    expect(classify(say('WAITING ON CHECKS: none; the epic is active'))).toEqual({ kind: 'silent' })
    expect(classify(say("WAITING ON CHECKS: PR #1282 (the other thread's branch)"))).toEqual({ kind: 'silent' })
    const t = thread({ branch: 'story/ours', messages: [msg({ text: 'WAITING ON CHECKS: PR #1282 (watch_pull_request)' })] })
    expect(classifyEnding(t, done, { nudgeCapReached: false, prs: [{ repo: 'o/r', number: 1282, headRef: 'story/theirs' }], repo: 'o/r' })).toEqual({ kind: 'silent' })
    expect(classifyEnding(t, done, { nudgeCapReached: false, prs: [{ repo: 'o/r', number: 1282, headRef: 'story/ours' }], repo: 'o/r' })).toMatchObject({ kind: 'waiting-on', wait: { kind: 'checks' } })
  })

  it('(#1039) reads a checks wait on a PR the thread linked even when the branch differs from the PR head', () => {
    const t = thread({
      branch: 'refactor/picker-state-redis',
      pullRequests: [{ repo: 'o/r', number: 1282, source: 'manual' }],
      messages: [msg({ text: 'WAITING ON CHECKS: PR #1282 (watch_pull_request)' })],
    })
    expect(classifyEnding(t, done, { nudgeCapReached: false, prs: [{ repo: 'o/r', number: 1282, headRef: 'feat/1030-redis-github-sync' }], repo: 'o/r' })).toMatchObject({ kind: 'waiting-on', wait: { kind: 'checks' } })
    // a `branch` link is T3's guess from the branch name, not a link: the mismatch still reads silent
    const guessed = thread({ branch: 'refactor/picker-state-redis', pullRequests: [{ repo: 'o/r', number: 1282, source: 'branch' }], messages: [msg({ text: 'WAITING ON CHECKS: PR #1282 (watch_pull_request)' })] })
    expect(classifyEnding(guessed, done, { nudgeCapReached: false, prs: [{ repo: 'o/r', number: 1282, headRef: 'feat/1030-redis-github-sync' }], repo: 'o/r' })).toEqual({ kind: 'silent' })
  })

  it('a long WAITING ON JAMES line after a reported docketship write failure carries no limit, and keeps the full line (docketship#22)', () => {
    const line = `Should Claude ${'really '.repeat(20)}post the saved decision?`
    const body = 'Every docketship write returned 403 from the hub, so the decision is not posted. Post it with the saved file at /tmp/decision.md.'
    const ending = classify(say(`${body}\n\nWAITING ON JAMES: ${line}`))
    expect(ending).toMatchObject({ kind: 'waiting-on', wait: { kind: 'james' }, text: line })
    expect(ending).not.toHaveProperty('limit')
    // the same long line with no failure report in the body still gets the limit
    expect(classify(say(`Done for now.\n\nWAITING ON JAMES: ${line}`))).toHaveProperty('limit')
  })

  it('a WAITING ON JAMES line whose first sentence breaks the 1b limits carries the sentence and its length (docketship#3252)', () => {
    const sentence = `Should Claude ${'really '.repeat(20)}merge the guard PR?`
    const ending = classify(say(`WAITING ON JAMES: ${sentence} Facts follow.`))
    expect(ending).toMatchObject({ kind: 'waiting-on', wait: { kind: 'james' } })
    expect((ending as { limit?: string }).limit).toContain(`${sentence.length} characters`)
    expect(classify(say('WAITING ON JAMES: add the GITHUB_TOKEN secret (Claude has no admin access)'))).not.toHaveProperty('limit')
    expect(classify(say(`WAITING ON PERSON @kiya-rah: ${sentence}`))).not.toHaveProperty('limit')
  })

  // docketship#3293: briefs say `WAITING ON OWNER:`; threads already in flight, and old briefs, still end `WAITING ON JAMES:`.
  it('reads WAITING ON OWNER as the owner wait, the same as the older WAITING ON JAMES', () => {
    const expected = { kind: 'waiting-on', pr: null, text: 'fix the Actions account (no billing access)', wait: { kind: 'james' }, source: 'prose', unrecommended: true }
    expect(classify(say('WAITING ON OWNER: fix the Actions account (no billing access)'))).toEqual(expected)
    expect(classify(say('WAITING ON JAMES: fix the Actions account (no billing access)'))).toEqual(expected)
  })

  // docketship#24: the message body above the WAITING ON line carries the owner's step; the ending keeps its fenced commands, paths and links.
  it('keeps the fenced commands, paths and links of the message body on the waiting-on ending', () => {
    const fence = '```'
    const body = `Run this:\n\n${fence}bash\ngh issue edit 24 --add-label needs-decision\n${fence}\n\nSee /srv/app/notes.md and https://github.com/o/r/issues/24.\n\nWAITING ON OWNER: run the command`
    expect(classify(say(body))).toEqual({
      kind: 'waiting-on', pr: null, text: 'run the command', wait: { kind: 'james' }, source: 'prose', unrecommended: true, context: 'Run this:\n\nSee /srv/app/notes.md and https://github.com/o/r/issues/24.',
      steps: { commands: ['gh issue edit 24 --add-label needs-decision'], paths: ['/srv/app/notes.md'], links: ['https://github.com/o/r/issues/24'] },
    })
    expect(classify(say('WAITING ON OWNER: run the command'))).not.toHaveProperty('steps')
  })

  it('reads WAITING ON JAMES, PERSON and UNTIL with their fields', () => {
    expect(classify(say('WAITING ON JAMES: fix the Actions account (no billing access)'))).toEqual({
      kind: 'waiting-on', pr: null, text: 'fix the Actions account (no billing access)', wait: { kind: 'james' }, source: 'prose', unrecommended: true,
    })
    expect(classify(say('WAITING ON PERSON @kiya-rah: answers to questions A to E on issue #156'))).toEqual({
      kind: 'waiting-on', pr: null, text: 'answers to questions A to E on issue #156', wait: { kind: 'person', login: 'kiya-rah' }, source: 'prose',
    })
    expect(classify(say('WAITING ON UNTIL 2026-10-24: the week-green condition'))).toMatchObject({ wait: { kind: 'until', date: '2026-10-24' } })
    expect(classify(say('WAITING ON UNTIL 2026-10-24T22:06Z: the week-green condition'))).toMatchObject({
      text: 'the week-green condition', wait: { kind: 'until', date: '2026-10-24T22:06Z' },
    })
  })

  // docketship#55: the owner wait carries the thread's own recommendation, or `unrecommended` when its message wrote none.
  // docketship#233: the context keeps every paragraph of the message body (the second one holds the reason), without the recommendation lines, cut to 1500 characters.
  it('keeps every paragraph of the body as the context, minus the recommendation lines', () => {
    const body = 'Items 1 to 5 hold on develop.\n\nItem 6 is tagged `owner:` in the epic.\nNo test took a new user from install to a finished story.\n\nRecommendation: confirm item 6 by walking the tutorial once.\n\n- Claude recommends: walk it\n\nWAITING ON OWNER: does the tutorial work?'
    expect(classify(say(body))).toMatchObject({ context: 'Items 1 to 5 hold on develop.\n\nItem 6 is tagged `owner:` in the epic. No test took a new user from install to a finished story.' })
  })

  it('cuts a long context at 1500 characters with an ellipsis', () => {
    const paragraph = `${'word '.repeat(100).trim()}.`
    const body = `${Array.from({ length: 6 }, () => paragraph).join('\n\n')}\n\nWAITING ON OWNER: pick`
    const context = (classify(say(body)) as { context?: string }).context ?? ''
    expect(context.length).toBeLessThanOrEqual(1500)
    expect(context.length).toBeGreaterThan(1400)
    expect(context.endsWith('…')).toBe(true)
    expect(context.startsWith(paragraph)).toBe(true)
  })

  it('reads the Recommendation line of an owner wait, and marks one with no recommendation', () => {
    const wrote = classify(say('Parked it.\nRecommendation: Move it, because the shared client owns backoff.\nWAITING ON OWNER: pick the home of the retry loop'))
    expect(wrote).toMatchObject({ recommendation: 'Move it, because the shared client owns backoff.', context: 'Parked it.' })
    expect(wrote).not.toHaveProperty('unrecommended')
    expect(classify(say('Parked it.\nWAITING ON OWNER: pick the home of the retry loop'))).toMatchObject({ unrecommended: true })
    expect(classify(say('Parked it.\nWAITING ON PERSON @kiya-rah: reply'))).not.toHaveProperty('unrecommended')
  })

  // docketship#199: a `Claude recommends:` line in the body of an owner wait is the recommendation, marked so the hub makes no model read.
  it('reads the Claude recommends line of an owner wait and marks it', () => {
    const wrote = classify(say('Parked it.\nClaude recommends: Move it. The shared client owns backoff.\nWAITING ON OWNER: pick the home of the retry loop'))
    expect(wrote).toMatchObject({ recommendation: 'Move it. The shared client owns backoff.', claudeLine: true })
    expect(wrote).not.toHaveProperty('unrecommended')
    expect(classify(say('Parked it.\nRecommendation: Move it, because x.\nWAITING ON OWNER: pick it'))).not.toHaveProperty('claudeLine')
  })

  it('recognizes a bot login as a PERSON wait without guessing a missing login', () => {
    expect(classify(say('WAITING ON PERSON @docketship[bot]: reply'))).toMatchObject({ wait: { kind: 'person', login: 'docketship[bot]' } })
    expect(classify(say('WAITING ON PERSON: reply'))).toEqual({ kind: 'silent' })
  })

  describe('a parked ending (#751)', () => {
    const parkedInput = (parked: string | undefined, cap = false) => classifyEnding(say('Parked the question; ending the turn.'), done, { nudgeCapReached: cap, ...(parked === undefined ? {} : { parked }) })

    it('reads a story with a ## Parked bullet and the needs-decision label as a question carrying the bullet', () => {
      expect(parkedInput('Should the cap be 3 or 5?')).toEqual({ kind: 'question', text: 'Should the cap be 3 or 5?', parked: true })
    })

    it('reads the same ending as a question past the nudge cap', () => {
      expect(parkedInput('Should the cap be 3 or 5?', true)).toEqual({ kind: 'question', text: 'Should the cap be 3 or 5?', parked: true })
    })

    it('reads an ending with no parked question as silent, and as missing at the cap', () => {
      expect(parkedInput(undefined)).toEqual({ kind: 'silent' })
      expect(parkedInput(undefined, true)).toEqual({ kind: 'missing' })
    })

    it('keeps a typed WAITING ON line ahead of the parked question', () => {
      expect(classifyEnding(say('WAITING ON CHECKS: CI (checks finish)'), done, { nudgeCapReached: false, parked: 'q' })).toMatchObject({ kind: 'waiting-on' })
    })
  })

  it('reads an untyped WAITING ON line and an unknown kind as silent', () => {
    expect(classify(say('WAITING ON: CI for #9 (watch_pull_request)'))).toEqual({ kind: 'silent' })
    expect(classify(say('WAITING ON LUNCH: a sandwich'))).toEqual({ kind: 'silent' })
    expect(classify(say('WAITING ON MERGE soon: the parser story'))).toEqual({ kind: 'silent' })
  })

  it('reads the last line that starts with WAITING ON, wherever it sits', () => {
    const exit = 'EXIT: servers=none timer=none stop-in=15m'
    expect(classify(say(`Pushed.\nWAITING ON CHECKS: CI (checks finish)\n${exit}`))).toMatchObject({ kind: 'waiting-on', wait: { kind: 'checks' } })
    expect(classify(say(`Pushed.\nWAITING ON: CI (checks finish)\n${exit}`))).toEqual({ kind: 'silent' })
    expect(classify(say('WAITING ON: old\nmore text\nWAITING ON CHECKS: CI (checks finish)\nThanks.'))).toMatchObject({ kind: 'waiting-on', wait: { kind: 'checks' } })
    expect(classify(say('WAITING ON CHECKS: CI (checks finish)\nWAITING ON: newer untyped'))).toEqual({ kind: 'silent' })
    expect(classify(say('Pushed.\n  WAITING ON CHECKS: CI (checks finish)\n\n  \n')).kind).toBe('waiting-on')
  })

  it('reads YOU CAN SETTLE THIS ISSUE NOW as claims-done', () => {
    expect(classify(say('Merged.\n  YOU CAN SETTLE THIS ISSUE NOW (PR #4)'))).toEqual({ kind: 'claims-done', source: 'prose' })
  })

  it('reads EXIT: done as claims-done', () => {
    expect(classify(say('Finished.\nEXIT: done'))).toEqual({ kind: 'claims-done', source: 'prose' })
    expect(classify(say('EXIT:   DONE'))).toEqual({ kind: 'claims-done', source: 'prose' })
  })

  it('does not read EXIT: blocked as claims-done', () => {
    expect(classify(say('EXIT: blocked')).kind).toBe('silent')
  })

  it('ranks claims-done above question', () => {
    expect(classify(say('EXIT: done\nAnything else?')).kind).toBe('claims-done')
  })

  it('reads a trailing question mark as question with the last paragraph', () => {
    expect(classify(say('Context here.\n\nWhich color should the header be?  \n'))).toEqual({
      kind: 'question',
      text: 'Which color should the header be?',
    })
  })

  it('reads an open user_input request as question without a question mark', () => {
    const t = thread({ messages: [msg({ text: 'Pick one.\n\nOption a or b' })], openUserInput: 'a or b' })
    expect(classify(t)).toEqual({ kind: 'question', text: 'Option a or b' })
  })

  it('reads a thread with no assistant message as silent', () => {
    expect(classify(thread())).toEqual({ kind: 'silent' })
    expect(classify(thread({ messages: [msg({ role: 'user', text: 'Are you there?' })] }))).toEqual({ kind: 'silent' })
  })

  it('reads open user_input as question even with no assistant message', () => {
    expect(classify(thread({ openUserInput: 'Which one?' })).kind).toBe('question')
  })

  it('reads plain text as silent, or missing at the nudge cap', () => {
    expect(classify(say('All done here.'))).toEqual({ kind: 'silent' })
    expect(classify(say('All done here.'), true)).toEqual({ kind: 'missing' })
  })

  it('reads the newest non-streaming assistant message', () => {
    const t = thread({
      messages: [
        msg({ text: 'WAITING ON CHECKS: #5 (monitor)', streaming: true, createdAt: ago(MIN) }),
        msg({ text: 'EXIT: done', createdAt: ago(2 * MIN) }),
        msg({ text: 'WAITING ON CHECKS: #1 (monitor)', createdAt: ago(9 * MIN) }),
        msg({ role: 'user', text: 'EXIT: blocked', createdAt: ago(30_000) }),
      ],
    })
    expect(classify(t)).toEqual({ kind: 'claims-done', source: 'prose' })
  })
})

describe('a typed docketship_report (#1075)', () => {
  const done = run('completed')
  const say = (text: string) => thread({ messages: [msg({ text })] })
  const classify = (t: ThreadFacts) => classifyEnding(t, done, { nudgeCapReached: false })
  // A thread whose message carries no `WAITING ON`/settle prose at all, so any correct ending can only come from the typed report.
  const report = (r: Report) => classifyEnding(thread({ messages: [msg({ text: 'Trailing prose with no WAITING ON line.' })] }), done, { nudgeCapReached: false, report: r })

  it('settles from report state settled with no prose regex match', () => {
    expect(report({ state: 'settled' })).toEqual({ kind: 'claims-done', source: 'report' })
  })

  it('waits from report state waiting on a ref with no prose regex match', () => {
    expect(report({ state: 'waiting', ref: '#582' })).toEqual({
      kind: 'waiting-on', pr: null, text: '', wait: { kind: 'merge', ref: '#582', trigger: 'close' }, source: 'report',
    })
  })

  it('takes waitsOn as a GitHub login addressed to that person', () => {
    expect(report({ state: 'waiting', waitsOn: 'kiya-rah' })).toEqual({
      kind: 'waiting-on', pr: null, text: '', wait: { kind: 'person', login: 'kiya-rah' }, source: 'report',
    })
  })

  it('a report with neither waitsOn nor ref waits on James', () => {
    expect(report({ state: 'waiting', text: 'Your move' })).toMatchObject({ kind: 'waiting-on', text: 'Your move', wait: { kind: 'james' }, source: 'report' })
  })

  it('still classifies old prose during the fallback release and logs source prose', () => {
    expect(classify(say('WAITING ON CHECKS: CI (checks finish)'))).toEqual({
      kind: 'waiting-on', pr: null, text: 'CI (checks finish)', wait: { kind: 'checks', pr: null }, source: 'prose',
    })
    expect(classify(say('EXIT: done'))).toEqual({ kind: 'claims-done', source: 'prose' })
  })

  it('a typed report wins over prose and logs source report', () => {
    expect(classifyEnding(say('WAITING ON CHECKS: CI (checks finish)'), done, { nudgeCapReached: false, report: { state: 'settled' } })).toEqual({ kind: 'claims-done', source: 'report' })
  })
})

describe('nudgeCount', () => {
  const t = thread({ messages: [] })
  it('counts nudge records for the thread', () => {
    const records = [nudge(t.threadId, ago(9 * MIN)), nudge(t.threadId, ago(8 * MIN)), nudge('other', ago(7 * MIN))]
    expect(nudgeCount(t, records)).toBe(2)
  })

  it('counts only nudges newer than the newest non-docketship user message', () => {
    const withUser = thread({
      messages: [
        msg({ role: 'user', createdAt: ago(5 * MIN), createdBy: null }),
        msg({ role: 'user', createdAt: ago(2 * MIN), createdBy: 'docketship' }),
      ],
    })
    const records = [nudge(withUser.threadId, ago(9 * MIN)), nudge(withUser.threadId, ago(8 * MIN)), nudge(withUser.threadId, ago(3 * MIN))]
    expect(nudgeCount(withUser, records)).toBe(1)
  })

  it('a user message whose id an automation record sent does not reset the count (the wire marks every bridge turn createdBy: user)', () => {
    const own = msg({ id: 'sent-nudge', role: 'user', createdAt: ago(2 * MIN), createdBy: 'user' })
    const withOwn = thread({ messages: [own] })
    const records: AutomationRecord[] = [
      { ...nudge(withOwn.threadId, ago(9 * MIN)) },
      { ...nudge(withOwn.threadId, ago(3 * MIN)), messageId: 'sent-nudge' },
    ]
    expect(nudgeCount(withOwn, records)).toBe(2)
  })

  it('a goal or wake turn the bridge sent does not reset the count either', () => {
    const own = msg({ id: 'sent-goal', role: 'user', createdAt: ago(MIN), createdBy: 'user' })
    const t2 = thread({ messages: [own] })
    const goal: AutomationRecord = { threadId: t2.threadId, rule: 'goal', key: 'a1', value: null, at: ago(2 * MIN), messageId: 'sent-goal' }
    expect(nudgeCount(t2, [nudge(t2.threadId, ago(9 * MIN)), goal])).toBe(1)
  })

  it('ignores other rules', () => {
    const goal: AutomationRecord = { threadId: t.threadId, rule: 'goal', key: 'm1', value: null, at: ago(MIN) }
    expect(nudgeCount(t, [goal])).toBe(0)
  })
})

describe('work: five rules in order', () => {
  const asks = (text: string, over: Partial<MessageFacts> = {}) => msg({ text, ...over })

  describe('rule 1: T3 unreadable', () => {
    it('returns unknown with the problem, ahead of every other rule', () => {
      const why: SourceProblem = { kind: 't3-db-locked' }
      const t = thread({ runs: [run('running')], messages: [asks('hi')] })
      expect(work(input([t], { t3Problem: why, launches: [launch()] }))).toEqual({ kind: 'unknown', why })
    })
  })

  describe('rule 3: a thread read from a failed environment read (#1351)', () => {
    const lastGoodAt = ago(30 * MIN)
    const down = new Map([['beta', { kind: 'network' } as SourceProblem]])

    it.each([
      ['a failed run', run('failed'), 'hello'],
      ['a completed run that claims done', run('completed'), 'YOU CAN SETTLE THIS ISSUE NOW.'],
      ['a completed run with no reply text', run('completed'), ''],
    ])('reads unknown, not an ending, for %s on the last good read of an unreachable environment', (_name, r, text) => {
      const t = thread({ runs: [r], messages: [asks(text)], environmentId: 'beta', lastGoodAt })
      expect(work(input([t], { unreachableEnvironments: down }))).toEqual({ kind: 'unknown', why: { kind: 'network' } })
    })

    it('reads the same thread as an ending once its facts are live', () => {
      const t = thread({ runs: [run('completed')], messages: [asks('YOU CAN SETTLE THIS ISSUE NOW.')], environmentId: 'beta' })
      expect(work(input([t], { unreachableEnvironments: down })).kind).toBe('ended')
    })

    it('keeps a running thread working, so its row does not vanish during the outage (#896)', () => {
      const t = thread({ runs: [run('running')], messages: [asks('On it.')], environmentId: 'beta', lastGoodAt })
      expect(work(input([t], { unreachableEnvironments: down })).kind).toBe('working')
    })

    // docketship#4319: the last good read freezes a thread's activity, so past the stall budget its frozen facts read as a stall the thread never had; the hub counted those rows as `fix:other`.
    const quietAt = ago(DEFAULT_REPO_POLICY.stallLimitMs + MIN)
    const unread = { environmentId: 'beta', lastGoodAt: quietAt }

    it('keeps a running thread working past stallLimitMs, not stalled quiet', () => {
      const t = thread({ runs: [run('running')], messages: [msg({ createdAt: quietAt })], ...unread })
      expect(work(input([t], { unreachableEnvironments: down }))).toEqual({ kind: 'working', thread: { threadId: t.threadId }, lastActivityAt: quietAt })
      const live = thread({ runs: [run('running')], messages: [msg({ createdAt: quietAt })], environmentId: 'beta' })
      expect(work(input([live])).kind).toBe('stalled')
    })

    it('keeps a delegating thread delegating past stallLimitMs, not stalled quiet', () => {
      const subagents = [{ status: 'running' as const, childThreadId: null }]
      const t = thread({ runs: [run('completed')], messages: [msg({ createdAt: quietAt })], subagents, ...unread })
      expect(work(input([t], { unreachableEnvironments: down })).kind).toBe('delegating')
      const live = thread({ runs: [run('completed')], messages: [msg({ createdAt: quietAt })], subagents, environmentId: 'beta' })
      expect(work(input([live])).kind).toBe('stalled')
    })

    it('keeps a thread with no first reply starting past firstReplyMs, not stalled no-first-reply', () => {
      const createdAt = ago(DEFAULT_BUDGETS.firstReplyMs + MIN)
      const t = thread({ createdAt, runs: [run('running')], environmentId: 'beta', lastGoodAt: createdAt })
      expect(work(input([t], { unreachableEnvironments: down })).kind).toBe('starting')
      const live = thread({ createdAt, runs: [run('running')], environmentId: 'beta' })
      expect(work(input([live])).kind).toBe('stalled')
    })
  })

  describe('rule 2: launch not yet listed', () => {
    it('reads unknown, not failed, past the deadline for a launch on an unreachable remote environment (#896)', () => {
      const why: SourceProblem = { kind: 'network' }
      const down = new Map([['beta', why]])
      const remote = launch({ attemptedAt: ago(60 * MIN), createdAt: ago(60 * MIN), environmentId: 'beta' })
      expect(work(input([], { launches: [remote], unreachableEnvironments: down }))).toEqual({ kind: 'unknown', why })
      // A launch on an environment that answered fails as before.
      const other = launch({ attemptedAt: ago(60 * MIN), createdAt: ago(60 * MIN), environmentId: 'alpha' })
      expect(work(input([], { launches: [other], unreachableEnvironments: down })).kind).toBe('failed')
    })

    it('still fails a local launch past the deadline while a remote environment is unreachable (#896)', () => {
      const down = new Map([['beta', { kind: 'network' } as SourceProblem]])
      const local = launch({ attemptedAt: ago(60 * MIN), createdAt: ago(60 * MIN) })
      expect(work(input([], { launches: [local], unreachableEnvironments: down })).kind).toBe('failed')
      expect(work(input([], { launches: [local] })).kind).toBe('failed')
    })

    it('reads starting unlisted since attemptedAt', () => {
      const l = launch({ attemptedAt: ago(10_000), kind: 'fix' })
      expect(work(input([], { launches: [l] }))).toEqual({
        kind: 'starting',
        launch: { threadId: l.threadId, kind: 'fix' },
        listed: false,
        step: 'worktree',
        since: ago(10_000),
      })
    })

    it('carries the launch record\'s step, so a launch past the worktree reads thread', () => {
      const l = launch({ attemptedAt: ago(10_000), sentAt: ago(5_000), step: 'thread' })
      expect(work(input([], { launches: [l] }))).toMatchObject({ kind: 'starting', listed: false, step: 'thread' })
    })

    it('stays starting just under the listed deadline, counted from the send', () => {
      const l = launch({ attemptedAt: ago(DEFAULT_BUDGETS.listedMs + 30_000), sentAt: ago(DEFAULT_BUDGETS.listedMs - 1) })
      expect(work(input([], { launches: [l] })).kind).toBe('starting')
    })

    it('fails as not-listed once the listed deadline passes after the send', () => {
      const l = launch({ attemptedAt: ago(DEFAULT_BUDGETS.listedMs + 5_000), sentAt: ago(DEFAULT_BUDGETS.listedMs + 1_000) })
      expect(work(input([], { launches: [l] }))).toEqual({
        kind: 'failed',
        launch: { threadId: l.threadId, kind: 'start' },
        why: 'not-listed',
        at: ago(1_000),
      })
    })

    it('fails exactly at the deadline after the send', () => {
      const l = launch({ attemptedAt: ago(DEFAULT_BUDGETS.listedMs + 5_000), sentAt: ago(DEFAULT_BUDGETS.listedMs) })
      expect(work(input([], { launches: [l] })).kind).toBe('failed')
    })

    // docketship#530: step 4 ran 68 s before launchThread was sent.
    it('stays starting past the listed deadline from the insert while launchThread is unsent', () => {
      const l = launch({ attemptedAt: ago(DEFAULT_BUDGETS.listedMs + 8_000), sentAt: null })
      expect(work(input([], { launches: [l] }))).toMatchObject({ kind: 'starting', listed: false, since: l.attemptedAt })
    })

    it('fails as not-listed once the unsent bound passes with launchThread never sent', () => {
      const l = launch({ attemptedAt: ago(DEFAULT_BUDGETS.unsentMs + 1_000), sentAt: null })
      expect(work(input([], { launches: [l] }))).toMatchObject({ kind: 'failed', why: 'not-listed', at: ago(1_000) })
    })

    it('outranks a current thread on the same subject', () => {
      const old = thread({ runs: [run('running')], messages: [asks('hi')] })
      expect(work(input([old], { launches: [launch()] }))).toMatchObject({ kind: 'starting', listed: false })
    })

    it('does not apply when the launch has an errorCode, is dismissed, or its thread is listed', () => {
      expect(work(input([], { launches: [launch({ errorCode: 'worktree' })] })).kind).not.toBe('starting')
      expect(work(input([], { launches: [launch({ dismissedAt: ago(1_000) })] }))).toEqual({ kind: 'none' })
      const l = launch()
      const listed = thread({ threadId: l.threadId, runs: [run('running')], messages: [asks('hi')] })
      expect(work(input([listed], { launches: [l] })).kind).toBe('working')
    })

    it('uses only the newest launch record', () => {
      const newer = launch({ createdAt: ago(20_000), attemptedAt: ago(20_000), dismissedAt: ago(1_000) })
      const older = launch({ createdAt: ago(40_000), attemptedAt: ago(40_000) })
      expect(work(input([], { launches: [older, newer] }))).toEqual({ kind: 'none' })
    })

    it('counts a listed thread with deletedAt as present and falls to rule 5', () => {
      const l = launch()
      const gone = thread({ threadId: l.threadId, deletedAt: ago(1_000), createdAt: ago(8_000) })
      expect(work(input([gone], { launches: [l] }))).toEqual({ kind: 'none', last: { threadId: gone.threadId } })
    })
  })

  describe('rule 3: a current thread', () => {
    it('3.1 asking: a pending user_input request', () => {
      const t = thread({ runs: [run('running')], openUserInput: 'Which color?', messages: [asks('hi')] })
      expect(work(input([t]))).toEqual({ kind: 'asking', thread: { threadId: t.threadId }, question: 'Which color?' })
    })

    it('3.1 asking outranks a missing run', () => {
      const t = thread({ openUserInput: 'Which?' })
      expect(work(input([t])).kind).toBe('asking')
    })

    it.each([
      ['no run', []],
      ['preparing', [run('preparing')]],
      ['queued', [run('queued')]],
      ['starting', [run('starting')]],
      ['running with no assistant message', [run('running')]],
    ])('3.2 starting listed: %s', (_name, runs) => {
      const t = thread({ createdAt: ago(MIN), runs })
      expect(work(input([t]))).toEqual({
        kind: 'starting',
        launch: { threadId: t.threadId, kind: 'start' },
        listed: true,
        since: ago(MIN),
      })
    })

    it('3.2 stalled no-first-reply once firstReplyMs passes', () => {
      const t = thread({ createdAt: ago(DEFAULT_BUDGETS.firstReplyMs), runs: [run('running')] })
      expect(work(input([t]))).toEqual({
        kind: 'stalled',
        thread: { threadId: t.threadId },
        why: 'no-first-reply',
        since: ago(DEFAULT_BUDGETS.firstReplyMs),
      })
    })

    it('3.2 stays starting just under firstReplyMs', () => {
      const t = thread({ createdAt: ago(DEFAULT_BUDGETS.firstReplyMs - 1), runs: [run('starting')] })
      expect(work(input([t])).kind).toBe('starting')
    })

    it('3.2 takes the launch kind from the matching launch record', () => {
      const t = thread({ createdAt: ago(MIN), runs: [] })
      const l = launch({ threadId: t.threadId, kind: 'answer', createdAt: ago(MIN + 500), attemptedAt: ago(MIN + 500) })
      expect(work(input([t], { launches: [l] }))).toMatchObject({ kind: 'starting', listed: true, launch: { kind: 'answer' } })
    })

    it('3.3 working: a running run with an assistant message', () => {
      const t = thread({ runs: [run('running')], messages: [msg({ createdAt: ago(3 * MIN) })] })
      expect(work(input([t]))).toEqual({ kind: 'working', thread: { threadId: t.threadId }, lastActivityAt: ago(3 * MIN) })
    })

    it('3.3 stalled quiet past stallLimitMs since the last activity', () => {
      const t = thread({ runs: [run('running')], messages: [msg({ createdAt: ago(DEFAULT_REPO_POLICY.stallLimitMs) })] })
      expect(work(input([t]))).toEqual({
        kind: 'stalled',
        thread: { threadId: t.threadId },
        why: 'quiet',
        since: ago(DEFAULT_REPO_POLICY.stallLimitMs),
      })
    })

    it('3.3 stays working just under stallLimitMs', () => {
      const t = thread({ runs: [run('running')], messages: [msg({ createdAt: ago(DEFAULT_REPO_POLICY.stallLimitMs - 1) })] })
      expect(work(input([t])).kind).toBe('working')
    })

    it('3.3 uses the policy stall limit', () => {
      const t = thread({ runs: [run('running')], messages: [msg({ createdAt: ago(5 * MIN) })] })
      const policy = { ...DEFAULT_REPO_POLICY, stallLimitMs: 4 * MIN }
      expect(work(input([t], { policy })).kind).toBe('stalled')
    })

    it.each(['completed', 'waiting'] as const)('3.4 delegating: a %s run with open subagents', (status) => {
      const child = thread({ messages: [msg({ createdAt: ago(MIN) })] })
      const t = thread({
        runs: [run(status)],
        messages: [msg({ createdAt: ago(10 * MIN) })],
        subagents: [
          { status: 'running', childThreadId: child.threadId },
          { status: 'completed', childThreadId: null },
          { status: 'running', childThreadId: null },
        ],
      })
      const byId = new Map([[t.threadId, t], [child.threadId, child]])
      expect(work(input([t], { allThreads: byId }))).toEqual({
        kind: 'delegating',
        thread: { threadId: t.threadId },
        children: 2,
        lastActivityAt: ago(MIN),
      })
    })

    it('3.4 stalled quiet while delegating past stallLimitMs', () => {
      const t = thread({
        runs: [run('completed')],
        messages: [msg({ createdAt: ago(40 * MIN) })],
        subagents: [{ status: 'running', childThreadId: null }],
      })
      expect(work(input([t]))).toMatchObject({ kind: 'stalled', why: 'quiet', since: ago(40 * MIN) })
    })

    it.each(['failed', 'interrupted', 'cancelled', 'rolled_back'] as const)('3.5 ended errored: %s', (status) => {
      const t = thread({ runs: [run(status)], messages: [asks('WAITING ON CHECKS: #3 (monitor)')] })
      expect(work(input([t]))).toEqual({
        kind: 'ended',
        thread: { threadId: t.threadId },
        ending: { kind: 'errored', status },
        draining: false,
      })
    })

    it('3.6 ended: completed run, ending from the last assistant message, draining false', () => {
      const t = thread({ runs: [run('completed')], messages: [asks('EXIT: done')] })
      expect(work(input([t]))).toEqual({
        kind: 'ended',
        thread: { threadId: t.threadId },
        ending: { kind: 'claims-done', source: 'prose' },
        draining: false,
      })
    })

    describe('#1035 a nudge whose sends all failed', () => {
      const say = (): MessageFacts => msg({ id: 'm-last', text: 'Done for now.', createdAt: ago(3 * MIN) })
      const nudged = (status: AutomationRecord['status'], key: string | null, t: ThreadFacts): AutomationRecord => ({ ...nudge(t.threadId, ago(2 * MIN)), key, status })

      it('reads the ending as missing (a needs-you row, not Ended, nudging) once the nudge for the newest message was dropped', () => {
        const t = thread({ runs: [run('completed')], messages: [say()] })
        expect(work(input([t], { automation: [nudged('dropped', 'm-last', t)] }))).toMatchObject({ kind: 'ended', ending: { kind: 'missing' } })
      })

      it('keeps the ending silent while the nudge is pending or sent, since a send can still land', () => {
        const t = thread({ runs: [run('completed')], messages: [say()] })
        expect(work(input([t], { automation: [nudged('pending', 'm-last', t)] }))).toMatchObject({ ending: { kind: 'silent' } })
        expect(work(input([t], { automation: [nudged('sent', 'm-last', t)] }))).toMatchObject({ ending: { kind: 'silent' } })
      })

      it('keeps the ending silent when the dropped nudge answered an older message, since the newest one is still owed a nudge', () => {
        const t = thread({ runs: [run('completed')], messages: [say()] })
        expect(work(input([t], { automation: [nudged('dropped', 'm-older', t)] }))).toMatchObject({ ending: { kind: 'silent' } })
      })
    })

    describe('#1311 a silent ending on a remote thread this bridge did not launch', () => {
      const say = (): MessageFacts => msg({ id: 'm-last', text: 'Done for now.', createdAt: ago(3 * MIN) })

      it('reads the ending as missing (a needs-you row), since the runtime skips every nudge to that thread', () => {
        const t = thread({ runs: [run('completed')], messages: [say()], environmentId: 'beta' })
        expect(work(input([t], { foreignThreads: new Set([t.threadId]) }))).toMatchObject({ kind: 'ended', ending: { kind: 'missing' } })
      })

      it('keeps the ending silent when this bridge launched the thread', () => {
        const t = thread({ runs: [run('completed')], messages: [say()], environmentId: 'beta' })
        expect(work(input([t], { foreignThreads: new Set() }))).toMatchObject({ kind: 'ended', ending: { kind: 'silent' } })
      })

      it('still reads a failed run as errored', () => {
        const t = thread({ runs: [run('failed')], messages: [say()], environmentId: 'beta' })
        expect(work(input([t], { foreignThreads: new Set([t.threadId]) }))).toMatchObject({ kind: 'ended', ending: { kind: 'errored', status: 'failed' } })
      })
    })

    describe('#550 unseen', () => {
      const reply = (): MessageFacts => asks('EXIT: done')
      it('an ended thread T3 has never reported a visit to is unseen', () => {
        const t = thread({ runs: [run('completed')], messages: [reply()], lastVisitedAt: null })
        expect(work(input([t]))).toMatchObject({ kind: 'ended', unseen: true })
      })

      it('a visit before the newest assistant message leaves the thread unseen', () => {
        const t = thread({ runs: [run('completed')], messages: [asks('EXIT: done', { createdAt: ago(MIN) })], lastVisitedAt: ago(5 * MIN) })
        expect(work(input([t]))).toMatchObject({ kind: 'ended', unseen: true })
      })

      it('a visit after the newest assistant message is seen', () => {
        const t = thread({ runs: [run('completed')], messages: [asks('EXIT: done', { createdAt: ago(5 * MIN) })], lastVisitedAt: ago(MIN) })
        expect(work(input([t]))).not.toHaveProperty('unseen')
      })
    })

    it('3.6 ended: waiting run sets draining true', () => {
      const t = thread({ runs: [run('waiting')], messages: [asks('WAITING ON CHECKS: #3')] })
      expect(work(input([t]))).toEqual({
        kind: 'ended',
        thread: { threadId: t.threadId },
        ending: { kind: 'waiting-on', pr: { repo: '', number: 3, url: '' }, text: '#3', wait: { kind: 'checks', pr: { repo: '', number: 3, url: '' } }, source: 'prose' },
        draining: true,
        endedAt: expect.any(String), // docketship#58: a wait carries the time of the thread's last word
      })
    })

    it('3.6 ended: question and silent endings', () => {
      const q = thread({ runs: [run('completed')], messages: [asks('Which one?')] })
      expect(work(input([q]))).toMatchObject({ kind: 'ended', ending: { kind: 'question', text: 'Which one?' } })
      const s = thread({ runs: [run('completed')], messages: [asks('Finished the change.')] })
      expect(work(input([s]))).toMatchObject({ kind: 'ended', ending: { kind: 'silent' } })
    })

    it('3.6 silent becomes missing once nudge records reach the cap', () => {
      const t = thread({ runs: [run('completed')], messages: [asks('Finished the change.')] })
      const records = [nudge(t.threadId, ago(9 * MIN)), nudge(t.threadId, ago(8 * MIN))]
      expect(work(input([t], { automation: records }))).toMatchObject({ kind: 'ended', ending: { kind: 'missing' } })
    })

    it('3.6 silent stays silent one nudge below the cap, and ignores other threads', () => {
      const t = thread({ runs: [run('completed')], messages: [asks('Finished the change.')] })
      const records = [nudge(t.threadId, ago(9 * MIN)), nudge('other', ago(8 * MIN))]
      expect(work(input([t], { automation: records }))).toMatchObject({ kind: 'ended', ending: { kind: 'silent' } })
    })

    it('3.6 a user message after the last nudge resets the cap', () => {
      const t = thread({
        runs: [run('completed')],
        messages: [asks('Finished the change.'), msg({ role: 'user', createdAt: ago(2 * MIN), createdBy: null })],
      })
      const records = [nudge(t.threadId, ago(9 * MIN)), nudge(t.threadId, ago(8 * MIN))]
      expect(work(input([t], { automation: records }))).toMatchObject({ kind: 'ended', ending: { kind: 'silent' } })
    })

    it('uses the newest unsettled thread and the run that activeRun picks', () => {
      const old = thread({ createdAt: ago(60 * MIN), runs: [run('failed')] })
      const settled = thread({ createdAt: ago(5 * MIN), settledAt: ago(MIN), runs: [run('running')], messages: [asks('hi')] })
      const cur = thread({ createdAt: ago(30 * MIN), runs: [run('completed', 1), run('running', 2), run('queued', 3)], messages: [asks('hi')] })
      expect(work(input([settled, cur, old]))).toMatchObject({ kind: 'working', thread: { threadId: cur.threadId } })
    })
  })

  describe('rule 4: failed launch', () => {
    it('reads failed when the errored launch is newer than every bound thread', () => {
      const t = thread({ createdAt: ago(60 * MIN), settledAt: ago(50 * MIN) })
      const l = launch({ errorCode: 't3-rejected', createdAt: ago(5 * MIN), attemptedAt: ago(4 * MIN) })
      expect(work(input([t], { launches: [l] }))).toEqual({
        kind: 'failed',
        launch: { threadId: l.threadId, kind: 'start' },
        why: 't3-rejected',
        at: ago(4 * MIN),
      })
    })

    it('reads failed with no bound threads', () => {
      const l = launch({ errorCode: 'worktree' })
      expect(work(input([], { launches: [l] })).kind).toBe('failed')
    })

    it('carries the disabled instance and project a config-blocked record names (#1045)', () => {
      const l = launch({ errorCode: 'config-blocked', errorText: 'Provider instance "claudeAgent_example-org" is disabled for project 43e', createdAt: ago(5 * MIN), attemptedAt: ago(4 * MIN) })
      expect(work(input([], { launches: [l] }))).toEqual({
        kind: 'failed',
        launch: { threadId: l.threadId, kind: 'start' },
        why: 'config-blocked',
        at: ago(4 * MIN),
        blocked: { instance: 'claudeAgent_example-org', project: '43e' },
      })
    })

    it('does not apply when a bound thread is newer than the launch', () => {
      const t = thread({ createdAt: ago(MIN), settledAt: ago(30_000) })
      const l = launch({ errorCode: 'no-project', createdAt: ago(5 * MIN) })
      expect(work(input([t], { launches: [l] }))).toEqual({ kind: 'none', last: { threadId: t.threadId } })
    })

    it('does not apply when dismissed', () => {
      const l = launch({ errorCode: 'worktree', dismissedAt: ago(1_000) })
      expect(work(input([], { launches: [l] }))).toEqual({ kind: 'none' })
    })

    // docketship#1705: a Start new from an ended thread leaves that thread unsettled until the new thread lists, so rule 3 would hide a launch failure that lands in between.
    describe('a launch newer than an ended thread that Start new retried (#1705)', () => {
      const erroredOld = () => thread({ createdAt: ago(60 * MIN), runs: [run('failed')], messages: [msg({ text: 'Crashed.' })] })
      const failedLaunch = (errorCode: NonNullable<LaunchRecord['errorCode']>) => launch({ errorCode, createdAt: ago(5 * MIN), attemptedAt: ago(4 * MIN) })

      it('reads failed when the old thread ended errored', () => {
        const t = erroredOld()
        const l = failedLaunch('worktree')
        expect(work(input([t], { launches: [l] }))).toEqual({ kind: 'failed', launch: { threadId: l.threadId, kind: 'start' }, why: 'worktree', at: ago(4 * MIN) })
      })

      it('reads failed when the old thread ended missing (its nudge was dropped)', () => {
        const t = thread({ createdAt: ago(60 * MIN), runs: [run('completed')], messages: [msg({ id: 'm-last', text: 'Done for now.', createdAt: ago(30 * MIN) })] })
        const dropped: AutomationRecord = { ...nudge(t.threadId, ago(20 * MIN)), key: 'm-last', status: 'dropped' }
        expect(work(input([t], { launches: [failedLaunch('not-listed')], automation: [dropped] }))).toMatchObject({ kind: 'failed', why: 'not-listed' })
      })

      it.each(['t3-rejected', 't3-unreachable', 'no-project', 'config-blocked'] as const)('keeps the ended thread for a %s config fault, which the retry sweep tries again (#1686)', (code) => {
        expect(work(input([erroredOld()], { launches: [failedLaunch(code)] }))).toMatchObject({ kind: 'ended', ending: { kind: 'errored' } })
      })

      it('keeps an ended thread whose ending is a question', () => {
        const t = thread({ createdAt: ago(60 * MIN), runs: [run('completed')], messages: [asks('Which color?')] })
        expect(work(input([t], { launches: [failedLaunch('worktree')] })).kind).toBe('ended')
      })

      it('keeps the old thread when it is newer than the launch', () => {
        const t = thread({ createdAt: ago(MIN), runs: [run('failed')], messages: [msg({ text: 'Crashed.' })] })
        expect(work(input([t], { launches: [failedLaunch('worktree')] })).kind).toBe('ended')
      })

      it('keeps an ended thread that is the launch own thread, listed by T3', () => {
        const l = failedLaunch('worktree')
        const own = thread({ threadId: l.threadId, createdAt: ago(60 * MIN), runs: [run('cancelled')], messages: [msg({ text: 'Stopped.' })] })
        expect(work(input([own], { launches: [l] })).kind).toBe('ended')
      })

      it('keeps the old thread when the launch is dismissed', () => {
        expect(work(input([erroredOld()], { launches: [{ ...failedLaunch('worktree'), dismissedAt: ago(MIN) }] })).kind).toBe('ended')
      })
    })

    it('loses to a current thread (rule 3)', () => {
      const t = thread({ createdAt: ago(60 * MIN), runs: [run('running')], messages: [asks('hi')] })
      const l = launch({ errorCode: 'worktree' })
      expect(work(input([t], { launches: [l] })).kind).toBe('working')
    })

    // docketship#1933: a thread docketship never bound opened the closing PR, so a failure older than the PR's creation is not the PR's state.
    describe('an open closing PR created after the failure (#1933)', () => {
      const closing = [{ repo: 'o/r', number: 7, url: 'https://github.com/o/r/pull/7' }]
      const withPr = (createdAt: string): Partial<WorkInput> => ({
        issue: { parked: [], labels: [], closingPrs: closing },
        prs: [{ repo: 'o/r', number: 7, headRef: 'story/x', createdAt }],
      })
      const failed = () => launch({ errorCode: 't3-rejected', createdAt: ago(60 * MIN), attemptedAt: ago(59 * MIN) })

      it('reads none when the PR was created after the failure', () => {
        expect(work(input([], { launches: [failed()], ...withPr(ago(30 * MIN)) }))).toEqual({ kind: 'none' })
      })

      it('reads failed when the failure came after the PR was created', () => {
        expect(work(input([], { launches: [failed()], ...withPr(ago(90 * MIN)) })).kind).toBe('failed')
      })

      it('reads failed when the story has no open closing PR', () => {
        expect(work(input([], { launches: [failed()], issue: { parked: [], labels: [], closingPrs: [] }, prs: [] })).kind).toBe('failed')
      })
    })
  })

  describe('rule 5: none', () => {
    it('reads none with no threads and no launches', () => {
      const w: Work = work(input([]))
      expect(w).toEqual({ kind: 'none' })
    })

    it('reads none with last set to the newest bound thread', () => {
      const older = thread({ createdAt: ago(60 * MIN), settledAt: ago(50 * MIN) })
      const newer = thread({ createdAt: ago(40 * MIN), archivedAt: ago(30 * MIN) })
      expect(work(input([older, newer]))).toEqual({ kind: 'none', last: { threadId: newer.threadId } })
    })
  })
})
