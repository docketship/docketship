// Shared builders for the thread-table tests: one minimal input per thread row, so a row starts from its own facts.
import type { ThreadFactsInput } from '../../../packages/core/src/index.ts'
import { DEFAULT_BUDGETS, DEFAULT_REPO_POLICY, type AutomationRecord, type LaunchRecord, type MessageFacts, type RunFacts, type RunStatus, type SourceProblem, type ThreadFacts } from '../../../src/core/model.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
export const now = NOW
export const MIN = 60_000
const HOUR_MS = 60 * MIN
const SUBJECT = 'story:o/r#1'

export const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString()

let seq = 0

export function msg(over: Partial<MessageFacts> = {}): MessageFacts {
  seq += 1
  return { id: `m${seq}`, role: 'assistant', createdAt: ago(MIN), text: 'hello', streaming: false, createdBy: null, ...over }
}

export function run(status: RunStatus, over: Partial<RunFacts> = {}): RunFacts {
  return { status, ordinal: 1, requestedAt: ago(5 * MIN), runId: null, ...over }
}

export function thread(over: Partial<ThreadFacts> = {}): ThreadFacts {
  seq += 1
  return {
    threadId: `t${seq}`, createdAt: ago(60 * MIN), updatedAt: ago(2 * MIN), settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: ago(0), branch: null,
    relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [], messages: [], openUserInput: null, subagents: [], ...over,
  }
}

export function launch(over: Partial<LaunchRecord> = {}): LaunchRecord {
  seq += 1
  return {
    threadId: `dk.x.${seq}`, subjectKey: SUBJECT, kind: 'start', commandId: `c${seq}`, attempts: 1, branch: null, createdAt: ago(10_000), attemptedAt: ago(10_000), sentAt: null,
    step: 'worktree', errorCode: null, errorText: null, dismissedAt: null, ...over,
  }
}

export const nudge = (threadId: string, at: string): AutomationRecord => ({ threadId, rule: 'nudge', key: null, value: null, at })

/** Facts over `bound`; `allThreads` lists the bound threads. */
export function facts(bound: ThreadFacts[] = [], over: Partial<ThreadFactsInput> = {}): ThreadFactsInput {
  return {
    subject: SUBJECT, bound, allThreads: new Map(bound.map((t) => [t.threadId, t])), launches: [], automation: [], budgets: DEFAULT_BUDGETS, policy: DEFAULT_REPO_POLICY, t3Problem: null, ...over,
  }
}

/** A thread whose run finished and whose newest assistant message says `text`. */
export const finishedWith = (text: string, over: Partial<ThreadFacts> = {}, status: RunStatus = 'completed'): ThreadFacts =>
  thread({ runs: [run(status)], messages: [msg({ text, createdAt: ago(MIN) })], ...over })

const issueWith = (over: Partial<NonNullable<ThreadFactsInput['issue']>> = {}): NonNullable<ThreadFactsInput['issue']> => ({ parked: [], labels: [], ...over })

/** For each row id, minimal facts that match that row and no earlier row. */
export const ROW_INPUT: Record<string, ThreadFactsInput> = {
  't3-problem': facts([], { t3Problem: { kind: 'network' } }),
  'launch-env-unreachable': facts([], { launches: [launch({ attemptedAt: ago(10 * MIN), environmentId: 'env1' })], unreachableEnvironments: new Map([['env1', { kind: 'network' }]]) }),
  'launch-not-listed': facts([], { launches: [launch({ attemptedAt: ago(10 * MIN) })] }),
  'launch-unlisted': facts([], { launches: [launch()] }),
  'asking': facts([thread({ openUserInput: 'which way?' })]),
  'stalled-first-reply': facts([thread({ createdAt: ago(20 * MIN) })]),
  'starting': facts([thread({ createdAt: ago(10_000) })]),
  'stalled-quiet-running': facts([thread({ runs: [run('running')], messages: [msg({ createdAt: ago(40 * MIN) })] })]),
  'working': facts([thread({ runs: [run('running')], messages: [msg()] })]),
  'stalled-quiet-delegating': facts([thread({ runs: [run('completed')], messages: [msg({ createdAt: ago(40 * MIN) })], subagents: [{ status: 'running', childThreadId: null }] })]),
  'delegating': facts([thread({ runs: [run('completed')], messages: [msg()], subagents: [{ status: 'running', childThreadId: null }] })]),
  'environment-unread': facts([finishedWith('ok', { lastGoodAt: ago(HOUR_MS) })]),
  'ended-question-cancelled': facts([finishedWith('ok', { createdAt: ago(60 * MIN), messages: [msg({ createdAt: ago(30 * MIN) })], runs: [run('completed', { requestedAt: ago(40 * MIN) })], cancelledUserInput: { text: 'which way?', askedAt: ago(20 * MIN), cancelledAt: ago(19 * MIN) } })]),
  'ended-worktree-missing-failed': facts([thread({ runs: [run('failed')], missingWorktree: { path: '/gone', checkedOutAt: null } })]),
  'ended-errored-quota': facts([thread({ runs: [run('failed', { error: 'You hit your weekly limit' })] })]),
  'ended-errored': facts([thread({ runs: [run('failed', { error: 'boom' })] })]),
  'ended-report-done': facts([finishedWith('ok')], { issue: issueWith({ report: { state: 'settled' } }) }),
  'ended-report-waiting': facts([finishedWith('ok')], { issue: issueWith({ report: { state: 'waiting', waitsOn: 'alice', text: 'review' } }) }),
  'ended-children-wait-problem': facts([finishedWith('WAITING ON #children')]),
  'ended-waiting': facts([finishedWith('WAITING ON JAMES: the choice')]),
  'ended-claims-done': facts([finishedWith('YOU CAN SETTLE THIS ISSUE NOW')]),
  'ended-question': facts([finishedWith('Shall it go on?')]),
  'ended-parked': facts([finishedWith('ok')], { issue: issueWith({ parked: ['which way?'], labels: ['needs-decision'] }) }),
  'ended-worktree-missing-idle': facts([finishedWith('ok', { missingWorktree: { path: '/gone', checkedOutAt: null } })]),
  'ended-missing': facts([finishedWith('ok')], { budgets: { ...DEFAULT_BUDGETS, nudgeCap: 0 } }),
  'ended-silent': facts([finishedWith('ok')]),
  'launch-failed-config-blocked': facts([], { launches: [launch({ errorCode: 'config-blocked', errorText: 'Provider instance "x" is disabled for project p' })] }),
  'launch-failed-internal': facts([], { launches: [launch({ errorCode: 'internal', errorText: 'step worktree: Error: x' })] }),
  'launch-failed': facts([], { launches: [launch({ errorCode: 't3-rejected' })] }),
  'none': facts([]),
}


/** Every combination of thread, launch and issue, each with one rotating nudge and T3 read pair, about 21,000 inputs. Shared by the equivalence and precedence tests. */
export function* sweepInputs(): Generator<ThreadFactsInput> {
  const texts = [
    'ok', 'Shall it go on?\n\nWhich way?', 'WAITING ON JAMES: the choice', 'WAITING ON CHECKS: #5', 'WAITING ON CHECKS: o/r#5', 'WAITING ON CHECKS: none', 'WAITING ON #children',
    'WAITING ON MERGE o/r#3: later', 'WAITING ON #3', 'WAITING ON PERSON @bob: review', 'WAITING ON UNTIL 2026-11-01: window', 'WAITING ON SOMETHING', 'earlier\nWAITING ON JAMES: x\nlater',
    'YOU CAN SETTLE THIS ISSUE NOW', 'EXIT: done', '',
  ]
  const threads: Array<[string, () => ThreadFacts | null]> = [
    ['no thread', () => null],
    ['asking', () => thread({ openUserInput: 'which way?' })],
    ['fresh', () => thread({ createdAt: ago(10_000) })],
    ['no reply, old', () => thread({ createdAt: ago(20 * MIN) })],
    ['queued', () => thread({ createdAt: ago(10_000), runs: [run('queued')] })],
    ['running, no reply, item recent', () => thread({ createdAt: ago(20 * MIN), runs: [run('running')], latestItemAt: ago(MIN) })],
    ['running, no reply, item old', () => thread({ createdAt: ago(20 * MIN), runs: [run('running')], latestItemAt: ago(15 * MIN) })],
    ['running, recent', () => thread({ runs: [run('running')], messages: [msg()] })],
    ['running, quiet', () => thread({ runs: [run('running')], messages: [msg({ createdAt: ago(40 * MIN) })] })],
    ['delegating, recent', () => thread({ runs: [run('completed')], messages: [msg()], subagents: [{ status: 'running', childThreadId: 'child' }] })],
    ['delegating, quiet', () => thread({ runs: [run('completed')], messages: [msg({ createdAt: ago(40 * MIN) })], subagents: [{ status: 'running', childThreadId: null }] })],
    ['subagent done', () => finishedWith('ok', { subagents: [{ status: 'completed', childThreadId: null }] })],
    ...texts.map((text): [string, () => ThreadFacts] => [`completed: ${text.slice(0, 20)}`, () => finishedWith(text)]),
    ['completed, no message', () => thread({ runs: [run('completed')] })],
    ['completed, streaming only', () => thread({ runs: [run('completed')], messages: [msg({ streaming: true })] })],
    ['waiting run', () => finishedWith('ok', {}, 'waiting')],
    ['unseen', () => finishedWith('ok', { lastVisitedAt: null })],
    ['failed', () => thread({ runs: [run('failed')] })],
    ['failed, error', () => thread({ runs: [run('failed', { error: 'boom' })] })],
    ['failed, claude quota', () => thread({ runs: [run('failed', { error: 'You hit your weekly limit. resets 8am' })] })],
    ['failed, claude quota, iso reset', () => thread({ runs: [run('failed', { error: 'Claude usage limit reached. resets 2026-10-10T08:00:00Z' })] })],
    ['failed, openrouter quota', () => thread({ runs: [run('failed', { error: 'requires more credits' })] })],
    ['failed, blank error', () => thread({ runs: [run('failed', { error: '  ' })] })],
    ['failed, worktree gone', () => thread({ runs: [run('failed')], missingWorktree: { path: '/gone', checkedOutAt: null } })],
    ['interrupted', () => thread({ runs: [run('interrupted')] })],
    ['cancelled', () => thread({ runs: [run('cancelled')] })],
    ['rolled back', () => thread({ runs: [run('rolled_back')] })],
    ['completed, worktree gone', () => finishedWith('ok', { missingWorktree: { path: '/gone', checkedOutAt: '/other' } })],
    ['question cancelled', () => finishedWith('ok', { messages: [msg({ createdAt: ago(30 * MIN) })], runs: [run('completed', { requestedAt: ago(40 * MIN) })], cancelledUserInput: { text: 'which?', askedAt: ago(20 * MIN), cancelledAt: ago(19 * MIN) } })],
    ['question cancelled, resumed', () => finishedWith('ok', { cancelledUserInput: { text: 'which?', askedAt: ago(20 * MIN), cancelledAt: ago(19 * MIN) } })],
    ['environment unread', () => finishedWith('ok', { lastGoodAt: ago(60 * MIN), environmentId: 'env1' })],
    ['environment unread, no id', () => finishedWith('ok', { lastGoodAt: ago(60 * MIN) })],
    ['settled', () => finishedWith('ok', { settledAt: ago(MIN) })],
    ['linked pr, other branch', () => finishedWith('WAITING ON CHECKS: o/r#5', { branch: 'other', pullRequests: [{ repo: 'o/r', number: 5, source: 'created' }] })],
    ['pr on other branch', () => finishedWith('WAITING ON CHECKS: o/r#5', { branch: 'other' })],
    ['malformed thread createdAt', () => thread({ createdAt: 'garbage' })],
    ['malformed thread createdAt, running', () => thread({ createdAt: 'garbage', runs: [run('running')], latestItemAt: 'garbage' })],
    ['malformed message createdAt', () => finishedWith('WAITING ON JAMES: x', { messages: [msg({ createdAt: 'garbage' }), msg({ createdAt: ago(MIN), text: 'ok' })] })],
    ['malformed message createdAt, running', () => thread({ runs: [run('running')], messages: [msg({ createdAt: 'garbage' })], updatedAt: '' })],
    ['malformed visit and update times', () => finishedWith('ok', { lastVisitedAt: 'garbage', updatedAt: 'garbage' })],
    ['malformed cancelled question times', () => finishedWith('ok', { cancelledUserInput: { text: 'which?', askedAt: 'garbage', cancelledAt: 'garbage' } })],
    ['two messages, equal createdAt', () => finishedWith('ok', { messages: [msg({ createdAt: ago(MIN), text: 'first?' }), msg({ createdAt: ago(MIN), text: 'second' })] })],
  ]
  const launches: Array<[string, (t: ThreadFacts | null) => LaunchRecord[]]> = [
    ['none', () => []],
    ['unlisted', () => [launch()]],
    ['unlisted, sent', () => [launch({ sentAt: ago(30_000) })]],
    ['unlisted, old', () => [launch({ attemptedAt: ago(10 * MIN) })]],
    ['unlisted, old, env down', () => [launch({ attemptedAt: ago(10 * MIN), environmentId: 'env1' })]],
    ['unlisted, fresh, env down', () => [launch({ environmentId: 'env1' })]],
    ['listed', (t) => [launch({ threadId: t?.threadId ?? 'dk.none.1' })]],
    ['failed config', () => [launch({ errorCode: 'config-blocked', errorText: 'Provider instance "x" is disabled for project p' })]],
    ['failed config, other text', () => [launch({ errorCode: 'config-blocked', errorText: 'nope' })]],
    ['failed internal', () => [launch({ errorCode: 'internal', errorText: 'step worktree: Error: x' })]],
    ['failed internal, no step', () => [launch({ errorCode: 'internal', errorText: 'x' })]],
    ['failed rejected', () => [launch({ errorCode: 't3-rejected' })]],
    ['failed worktree', () => [launch({ errorCode: 'worktree' })]],
    ['failed, listed', (t) => [launch({ errorCode: 'internal', threadId: t?.threadId ?? 'dk.none.1' })]],
    ['failed, dismissed', () => [launch({ errorCode: 'internal', dismissedAt: ago(MIN) })]],
    ['failed, older than thread', () => [launch({ errorCode: 'internal', createdAt: ago(2 * 60 * MIN) })]],
    ['two: failed then fresh', () => [launch({ errorCode: 'internal', createdAt: ago(5 * MIN) }), launch()]],
    ['two: fresh then failed', () => [launch(), launch({ errorCode: 'internal', createdAt: ago(5 * MIN) })]],
    ['two: newest failed listed first', () => [launch({ errorCode: 'internal', createdAt: ago(MIN) }), launch({ createdAt: ago(5 * MIN) })]],
    ['two: newest failed listed last', () => [launch({ createdAt: ago(5 * MIN) }), launch({ errorCode: 'internal', createdAt: ago(MIN) })]],
    ['two: equal createdAt', () => [launch({ errorCode: 'internal', createdAt: ago(MIN) }), launch({ createdAt: ago(MIN) })]],
    ['malformed createdAt', () => [launch({ errorCode: 'internal', createdAt: 'garbage' })]],
    ['malformed attemptedAt, unlisted', () => [launch({ attemptedAt: 'garbage' })]],
    ['malformed sentAt, unlisted', () => [launch({ sentAt: 'garbage' })]],
  ]
  const issues: Array<[string, ThreadFactsInput['issue']]> = [
    ['none', undefined],
    ['null', null],
    ['plain', { parked: [], labels: [] }],
    ['report settled', { parked: [], labels: [], report: { state: 'settled' } }],
    ['report waiting, person', { parked: [], labels: [], report: { state: 'waiting', waitsOn: ' bob ', text: ' why ' } }],
    ['report waiting, ref', { parked: [], labels: [], report: { state: 'waiting', ref: '#7' } }],
    ['report waiting, none', { parked: [], labels: [], report: { state: 'waiting' } }],
    ['parked', { parked: ['', 'which way?'], labels: ['needs-decision'] }],
    ['parked, no label', { parked: ['which way?'], labels: [] }],
    ['epic, children', { parked: [], labels: [], kind: 'epic', epicChildren: { problems: [] }, children: [{ ref: 'o/r#2', state: 'open' }] }],
    ['epic, no children', { parked: [], labels: [], kind: 'epic', epicChildren: { problems: [] }, children: [] }],
    ['epic, problem', { parked: [], labels: [], kind: 'epic', epicChildren: { problems: ['sub-issues stale'] } }],
    ['epic, unread', { parked: [], labels: [], kind: 'epic' }],
    ['story', { parked: [], labels: [], kind: 'story' }],
  ]
  const automation: Array<[string, (t: ThreadFacts | null) => AutomationRecord[]]> = [
    ['none', () => []],
    ['one nudge', (t) => (t === null ? [] : [nudge(t.threadId, ago(30_000))])],
    ['two nudges', (t) => (t === null ? [] : [nudge(t.threadId, ago(30_000)), nudge(t.threadId, ago(20_000))])],
    ['dropped nudge', (t) => (t === null ? [] : [{ ...nudge(t.threadId, ago(30_000)), key: t.messages[0]?.id ?? null, status: 'dropped' }])],
    ['nudges before a user message', (t) => (t === null ? [] : [nudge(t.threadId, ago(30 * MIN)), nudge(t.threadId, ago(29 * MIN))])],
  ]
  const reads: Array<[string, Partial<ThreadFactsInput>]> = [
    ['ok', {}],
    ['t3 down', { t3Problem: { kind: 'auth' } }],
    ['env map', { unreachableEnvironments: new Map<string, SourceProblem>([['env1', { kind: 'rate-limited', resetAt: ago(-MIN) }]]) }],
    ['prs', { prs: [{ repo: 'o/r', number: 5, headRef: 'feat' }] }],
    ['stall limit short', { policy: { ...facts().policy, stallLimitMs: MIN } }],
    ['cap zero', { budgets: { ...DEFAULT_BUDGETS, nudgeCap: 0 } }],
  ]
  // Thread x launch x issue is the full cross product. Nudge and T3 read rotate through their own 30 pairs along that product, so every thread meets every pair.
  const pairs = automation.flatMap(([, makeAutomation]) => reads.map(([, read]) => ({ makeAutomation, read })))
  let count = 0
  for (const [, makeThread] of threads) {
    for (const [, makeLaunches] of launches) {
      for (const [, issue] of issues) {
        const { makeAutomation, read } = pairs[count % pairs.length]!
        const t = makeThread()
        const bound = t === null ? [] : [t]
        const withForeign = t !== null && count % 7 === 0 ? { foreignThreads: new Set([t.threadId]) } : {}
        yield facts(bound, { launches: makeLaunches(t), automation: makeAutomation(t), ...(issue === undefined ? {} : { issue }), ...read, ...withForeign })
        count++
      }
    }
  }
}
