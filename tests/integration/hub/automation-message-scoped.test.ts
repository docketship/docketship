// docketship#2648 (reqts/hub-event-derive.md, rule 5): the message runner evaluates the subjects its feed names, the subjects it owes work on, and the live threads' subjects, and asks the feed for no other row.
// 2,000 story rows, 3 of them changed, no live thread elsewhere: 3 evaluated.
import { describe, expect, it } from 'vitest'
import { createMessageRunner } from '../../../packages/hub/src/automation-message.ts'
import type { RowBatch, RowFeed } from '../../../packages/hub/src/row-feed.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type IssueFacts, type LaunchRecord, type SubjectKey, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import { deriveRows } from '../../../src/core/derive.js'
import { iso, message, MIN, REPO, run, T0, thread } from '../../helpers/runtime-fixtures.js'

const ROWS = 2_000
const storyKey = (n: number): SubjectKey => `story:${REPO}#${n}`
const issueOf = (n: number): IssueFacts => ({
  key: storyKey(n), repo: REPO, number: n, kind: 'story', title: `Story ${n}`, url: `https://github.com/${REPO}/issues/${n}`, state: n <= 3 ? 'open' : 'closed', stateReason: n <= 3 ? null : 'completed',
  createdAt: iso(-10 * 24 * 60 * MIN), updatedAt: iso(-60 * MIN), closedAt: n <= 3 ? null : iso(-10 * MIN), labels: [], marker: null, blockedBy: [], markerRefs: [], hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [],
  children: [], epic: null, dataFindings: [], closingPrs: [],
})
const goalThread = (n: number): ThreadFacts => thread({ threadId: threadIdFor(storyKey(n), `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`), runs: [run('completed')], messages: [message(`g${n}`, 'Done-when written.\nGOAL: x\nWAITING ON CHECKS: review (a)')] })
const launchOf = (t: ThreadFacts, n: number): LaunchRecord => ({ threadId: t.threadId, subjectKey: storyKey(n), kind: 'start', commandId: `c${n}`, branch: null, createdAt: iso(-60 * MIN), attemptedAt: iso(-60 * MIN), sentAt: iso(-60 * MIN), attempts: 1, step: 'thread', errorCode: null, errorText: null }) as LaunchRecord

describe('the message runner reads only the rows its feed names (docketship#2648)', () => {
  it('evaluates 3 subjects of 2,000 rows when 3 changed, sends their goals, and asks the feed for no other row', async () => {
    const issues = Array.from({ length: ROWS }, (_, i) => issueOf(i + 1))
    const threads = [1, 2, 3].map(goalThread)
    const launches = threads.map((t, i) => launchOf(t, i + 1))
    const github = { issues, prs: [], envs: [], problem: null }
    const records: AutomationRecord[] = []
    const ledger = () => ({ launches, adopted: {}, snoozes: [], automation: records })
    const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } }
    const rows = new Map(deriveRows({ github, t3: { threads, problem: null }, ledger: ledger(), policy }, new Date(T0)).rows.map((row) => [row.key, row]))
    expect(rows.size).toBe(ROWS)
    const changed = new Set<SubjectKey>([1, 2, 3].map(storyKey))
    const lookups: SubjectKey[] = []
    const batches: RowBatch[] = [{ seed: false, subjects: changed }]
    const feed: RowFeed = { take: async () => batches.shift() ?? { seed: false, subjects: new Set() }, settle: async () => undefined, rowOf: (key) => (lookups.push(key), rows.get(key)) }
    const evaluated: SubjectKey[][] = []
    const sent: string[] = []
    const runner = createMessageRunner({
      sources: { github: () => github, threads: () => threads, ledger, policy: () => policy, rowFeed: feed },
      holds: async () => true,
      threads: { list: async () => [], get: async () => undefined, message: async (threadId, input) => void sent.push(`${threadId}:${input.text}`), command: async () => ({}) },
      automation: { record: async (id, record) => void records.push({ ...record, commandId: id }), mark: async () => undefined },
      claims: null,
      inputs: { pendingRequests: () => new Set<string>(), wakeText: async () => 'wake', wakeReceipt: async (_threadId, messageId) => messageId, endingNudges: true },
      newId: (() => { let n = 0; return () => `rec-${++n}` })(),
      now: () => new Date(T0),
      onEvaluate: (subjects) => evaluated.push([...subjects].sort()),
    })
    const pass = await runner.pass()
    expect(pass.sent.map((s) => s.rule)).toEqual(['goal', 'goal', 'goal'])
    expect(new Set(evaluated.flat())).toEqual(changed)
    expect(lookups.every((key) => changed.has(key))).toBe(true)
  })
})
