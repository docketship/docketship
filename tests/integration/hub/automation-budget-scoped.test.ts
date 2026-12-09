// docketship#2648 (reqts/hub-event-derive.md, rule 5): the budget runner evaluates the subjects its feed names and the live threads' subjects, and asks the feed for no other row.
// 2,000 story rows, 3 of them changed, one running thread (over its hours budget): the 3 changed subjects are evaluated, and the running thread's run is interrupted.
import { describe, expect, it } from 'vitest'
import { createBudgetRunner } from '../../../packages/hub/src/automation-budget.ts'
import type { RowBatch, RowFeed } from '../../../packages/hub/src/row-feed.ts'
import { createAutomationWriter, writableAutomationStore } from '../../../packages/hub/src/index.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type IssueFacts, type SubjectKey, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import { deriveRows } from '../../../src/core/derive.js'
import { createStoryBudget } from '../../../src/budget/story-budget.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { iso, MIN, REPO, run, T0, thread } from '../../helpers/runtime-fixtures.js'

const ROWS = 2_000
const storyKey = (n: number): SubjectKey => `story:${REPO}#${n}`
const issueOf = (n: number): IssueFacts => ({
  key: storyKey(n), repo: REPO, number: n, kind: 'story', title: `Story ${n}`, url: `https://github.com/${REPO}/issues/${n}`, state: n === 7 ? 'open' : 'closed', stateReason: n === 7 ? null : 'completed',
  createdAt: iso(-10 * 24 * 60 * MIN), updatedAt: iso(-60 * MIN), closedAt: n === 7 ? null : iso(-10 * MIN), labels: [], marker: null, blockedBy: [], markerRefs: [], hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [],
  children: [], epic: null, dataFindings: [], closingPrs: [],
})

describe('the budget runner reads only the rows its feed names (docketship#2648)', () => {
  it('evaluates the 3 changed subjects and the running thread\'s subject of 2,000 rows, and interrupts the run over its hours budget', async () => {
    const issues = Array.from({ length: ROWS }, (_, i) => issueOf(i + 1))
    const running: ThreadFacts = thread({ threadId: threadIdFor(storyKey(7), 'aaaaaaaa-aaaa-4aaa-8aaa-000000000007'), runs: [{ ...run('running'), runId: 'run-1' }] })
    const threads = [running]
    const github = { issues, prs: [], envs: [], problem: null }
    const records: AutomationRecord[] = []
    const ledger = () => ({ launches: [], adopted: {}, snoozes: [], automation: records })
    const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } }
    const rows = new Map(deriveRows({ github, t3: { threads, problem: null }, ledger: ledger(), policy }, new Date(T0)).rows.map((row) => [row.key, row]))
    const changed = new Set<SubjectKey>([1, 2, 3].map(storyKey))
    const lookups: SubjectKey[] = []
    const batches: RowBatch[] = [{ seed: false, subjects: changed }]
    const feed: RowFeed = { take: async () => batches.shift() ?? { seed: false, subjects: new Set() }, settle: async () => undefined, rowOf: (key) => (lookups.push(key), rows.get(key)) }
    const state = createMemoryStateStore()
    // The story's window opened 80 hours ago against a 72 hour budget.
    const clock = { at: T0 - 80 * 3_600_000 }
    const budget = createStoryBudget({ store: state, limits: { launches: 8, turns: 50, hours: 72 }, now: () => new Date(clock.at), park: async () => undefined, holder: 'hub', warn: () => undefined })
    await budget.recordRuns(storyKey(7), [{ threadId: running.threadId, ordinal: 1, since: new Date(clock.at).toISOString() }])
    clock.at = T0
    const evaluated: SubjectKey[][] = []
    const commands: string[] = []
    const runner = createBudgetRunner({
      claims: createEffectClaims({ store: state, holder: 'hub', warn: () => undefined, now: () => new Date(T0) }),
      threads: { list: async () => [{ ...running, machineId: 'beta', stale: false, title: 'Work story 7', projectId: 'p1', worktreePath: null, scheduledTasks: [], modelSelection: null, openUserInput: null } as never], command: async (threadId: string, verb: string) => (commands.push(`${verb}:${threadId}`), {}) } as never,
      github: () => github,
      ledger,
      rowFeed: feed,
      budget,
      automation: createAutomationWriter(writableAutomationStore(state)),
      holds: async () => true,
      sentModel: () => undefined,
      gh: { run: async () => ({ stdout: '{"body":"","state":"open","state_reason":null}', stderr: '' }) },
      now: () => new Date(T0),
      newId: (() => { let n = 0; return () => `cmd-${++n}` })(),
      warn: () => undefined,
      onEvaluate: (subjects) => evaluated.push([...subjects].sort()),
    })
    await runner.pass()
    expect(new Set(evaluated.flat())).toEqual(new Set([...changed, storyKey(7)]))
    expect(commands).toEqual([`interrupt:${running.threadId}`])
    expect(lookups.every((key) => changed.has(key) || key === storyKey(7))).toBe(true)
    expect(new Set(lookups).size).toBeLessThanOrEqual(4)
  })
})
