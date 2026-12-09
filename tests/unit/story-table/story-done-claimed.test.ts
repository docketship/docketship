// docketship#2035: the done-claimed override (src/core/derive.ts, the block after `doneEligible`) equals the table's override row.
// Each scenario runs deriveRows on a story with threads and launches, and runs the table on the same story with the doneClaim those threads and launches mean.
import { describe, expect, it } from 'vitest'
import { evaluateStory, storyStateName, type DoneClaim, type StoryFactsInput } from '../../../packages/core/src/index.ts'
import { deriveRows } from '../../../src/core/derive.js'
import { closeHold } from '../../../src/core/facts.js'
import { DEFAULT_BUDGETS, DEFAULT_REPO_POLICY, UNDELIVERED_WAKE_REASON, type LaunchRecord, type RepoPolicy, type Sources, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import { at, issue, now } from './helpers.ts'

const KEY = 'story:o/r#1'
const MIN = 60_000
const iso = (offsetMs: number): string => new Date(now.getTime() + offsetMs).toISOString()
const BANNER = '____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________'

const thread = (text: string): ThreadFacts => ({
  threadId: threadIdFor(KEY, 'u1'), createdAt: iso(-30 * MIN), updatedAt: iso(-1 * MIN), settledAt: iso(-5 * MIN), archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null,
  relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-30 * MIN), runId: null }],
  messages: [{ id: 'm9', role: 'assistant', createdAt: iso(-6 * MIN), text, streaming: false, createdBy: null }], openUserInput: null, subagents: [],
})

const launch = (over: Partial<LaunchRecord> = {}): LaunchRecord => ({
  threadId: threadIdFor(KEY, 'u1'), subjectKey: KEY, kind: 'start', commandId: 'c1', attempts: 1, branch: null, createdAt: iso(-31 * MIN), attemptedAt: iso(-31 * MIN), sentAt: null,
  step: 'worktree', errorCode: null, errorText: null, dismissedAt: null, ...over,
})

interface Scenario {
  name: string;
  threads: ThreadFacts[];
  launches: LaunchRecord[];
  /** What the scenario means to the override row, before the hold is read from the story and policy. Undefined: no doneClaim. */
  claim: Omit<DoneClaim, 'hold'> | undefined;
}

const after = (kind: LaunchRecord['kind'], over: Partial<LaunchRecord> = {}): LaunchRecord =>
  launch({ kind, threadId: threadIdFor(KEY, 'u2'), createdAt: iso(-2 * MIN), attemptedAt: iso(-2 * MIN), dismissedAt: iso(-1 * MIN), ...over })

const SCENARIOS: Scenario[] = [
  { name: 'no thread and no launch', threads: [], launches: [], claim: undefined },
  { name: 'a settled thread that said done', threads: [thread(`Done.\n${BANNER}`)], launches: [launch()], claim: { idle: true, settledDone: true, launchedLater: false } },
  { name: 'a settled thread that said EXIT: done', threads: [thread('All holds.\nEXIT: done')], launches: [launch()], claim: { idle: true, settledDone: true, launchedLater: false } },
  { name: 'a settled thread that did not say done', threads: [thread('I stopped here.')], launches: [launch()], claim: { idle: true, settledDone: false, launchedLater: false } },
  { name: 'a done thread, then a cleanup launch', threads: [thread(`Done.\n${BANNER}`)], launches: [launch(), after('cleanup')], claim: { idle: true, settledDone: true, launchedLater: false } },
  { name: 'a done thread, then a dismissed failed start launch', threads: [thread(`Done.\n${BANNER}`)], launches: [launch(), after('start', { errorCode: 'internal', errorText: 'boom' })], claim: { idle: true, settledDone: true, launchedLater: true } },
]

const HOLDS: Array<{ name: string; over: Partial<StoryFactsInput['issue']>; policy: Partial<RepoPolicy> }> = [
  { name: 'no hold', over: {}, policy: {} },
  { name: 'risk high', over: {}, policy: { risk: 'high' } },
  { name: 'an unaccepted James item', over: { openOwnerItems: 1 }, policy: {} },
  { name: 'a merge_hold label', over: { labels: ['risk/schema'] }, policy: { mergeHold: { hold: [], holdPaths: [], labels: ['risk/schema'] } } },
]

const BASE_STATES = ['Ready', 'InReview', 'ClosedDone', 'ClosedDropped', 'ClosedItems', 'Define', 'Repro', 'Review', 'Answer', 'Approve', 'Stopped', 'Blocked', 'Deferred', 'HeldOnHold', 'HeldMarker', 'HeldData', 'HeldExternal', 'HeldUntrusted'] as const

describe('the done-claimed override equals derive.ts', () => {
  it('on every base state x scenario x hold (deriveRows and the table give the same disposition)', () => {
    let compared = 0
    const claimedFrom = new Set<string>()
    for (const state of BASE_STATES) {
      for (const sc of SCENARIOS) {
        for (const hold of HOLDS) {
          const start = at(state)
          const story = issue({ ...start.issue, ...hold.over, labels: [...start.issue.labels, ...(hold.over.labels ?? [])] })
          const repoPolicy: RepoPolicy = { ...DEFAULT_REPO_POLICY, ...start.policy, ...hold.policy, holds: [...start.policy.holds, ...(hold.policy.holds ?? [])] }
          const sources: Sources = {
            github: { issues: [story], prs: [], envs: [], problem: null },
            t3: { threads: sc.threads, problem: null },
            ledger: { launches: sc.launches, adopted: {}, snoozes: [], automation: [] },
            policy: { repos: { 'o/r': repoPolicy } },
            budgets: DEFAULT_BUDGETS,
          }
          const row = deriveRows(sources, now).rows.find((r) => r.key === KEY)
          if (row === undefined) throw new Error('no row')
          const input: StoryFactsInput = { issue: story, policy: repoPolicy, ...(sc.claim === undefined ? {} : { doneClaim: { ...sc.claim, hold: closeHold(story, repoPolicy) } }) }
          const table = evaluateStory(input, now).disposition
          expect(table, `${state} / ${sc.name} / ${hold.name}`).toEqual(row.state.facts)
          if (storyStateName(table) === 'DoneClaimed') claimedFrom.add(state)
          compared++
        }
      }
    }
    expect(compared).toBe(BASE_STATES.length * SCENARIOS.length * HOLDS.length)
    // The override fires from Ready and from Stopped, and from no other base state.
    expect([...claimedFrom].sort()).toEqual(['Ready', 'Stopped'])
  })

  // docketship#4861: a `wake undelivered` marker reads a story with an open closing PR as Ready; the done claim then reads in-review in both.
  it('on a wake-undelivered story with an open closing PR, for each scenario', () => {
    const story = issue({ marker: { status: 'ready', rawStatus: 'ready', reason: UNDELIVERED_WAKE_REASON, until: null, confirmedAt: null }, closingPrs: [{ repo: 'o/r', number: 7, url: 'https://github.com/o/r/pull/7' }] })
    const repoPolicy: RepoPolicy = { ...DEFAULT_REPO_POLICY }
    const inReview: string[] = []
    for (const sc of SCENARIOS) {
      const sources: Sources = { github: { issues: [story], prs: [], envs: [], problem: null }, t3: { threads: sc.threads, problem: null }, ledger: { launches: sc.launches, adopted: {}, snoozes: [], automation: [] }, policy: { repos: { 'o/r': repoPolicy } }, budgets: DEFAULT_BUDGETS }
      const row = deriveRows(sources, now).rows.find((r) => r.key === KEY)
      if (row === undefined) throw new Error('no row')
      const table = evaluateStory({ issue: story, policy: repoPolicy, ...(sc.claim === undefined ? {} : { doneClaim: { ...sc.claim, hold: closeHold(story, repoPolicy) } }) }, now)
      expect(table.disposition, sc.name).toEqual(row.state.facts)
      expect(row.decided, sc.name).toEqual({ by: table.row.id, state: table.row.to })
      if (table.row.id === 'claimed-in-review') inReview.push(sc.name)
    }
    expect(inReview).toEqual(['a settled thread that said done', 'a settled thread that said EXIT: done', 'a done thread, then a cleanup launch'])
  })
})
