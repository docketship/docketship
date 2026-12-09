// docketship#2648 (reqts/hub-event-derive.md, rule 5): the settle runner evaluates the subjects its feed names and no other row. 2,000 story rows, 3 of them changed: 3 evaluated.
import { describe, expect, it } from 'vitest'
import { createSettleRunner } from '../../../packages/hub/src/automation-settle.ts'
import type { RowBatch, RowFeed } from '../../../packages/hub/src/row-feed.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type IssueFacts, type SubjectKey, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import { deriveRows } from '../../../src/core/derive.js'
import { iso, message, MIN, REPO, T0, thread } from '../../helpers/runtime-fixtures.js'

const ROWS = 2_000
const storyKey = (n: number): SubjectKey => `story:${REPO}#${n}`
const closed = (n: number): IssueFacts => ({
  key: storyKey(n), repo: REPO, number: n, kind: 'story', title: `Story ${n}`, url: `https://github.com/${REPO}/issues/${n}`, state: 'closed', stateReason: 'completed',
  createdAt: iso(-10 * 24 * 60 * MIN), updatedAt: iso(-60 * MIN), closedAt: iso(-10 * MIN), labels: [], marker: null, blockedBy: [], markerRefs: [], hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [],
  children: [], epic: null, dataFindings: [], closingPrs: [],
})
const doneThread = (n: number): ThreadFacts => thread({ threadId: threadIdFor(storyKey(n), `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`), messages: [message(`m${n}`, 'done.\nYOU CAN SETTLE THIS ISSUE NOW.')] })

describe('the settle runner reads only the rows its feed names (docketship#2648)', () => {
  it('evaluates 3 subjects of 2,000 rows when 3 changed, and asks the feed for no other row', async () => {
    const issues = Array.from({ length: ROWS }, (_, i) => closed(i + 1))
    const threads = [1, 2, 3].map(doneThread)
    const github = { issues, prs: [], envs: [], problem: null }
    const ledger = { launches: [], adopted: {}, snoozes: [], automation: [] as AutomationRecord[] }
    const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } }
    const rows = new Map(deriveRows({ github, t3: { threads, problem: null }, ledger, policy }, new Date(T0)).rows.map((row) => [row.key, row]))
    expect(rows.size).toBe(ROWS)
    const changed = new Set<SubjectKey>([1, 2, 3].map(storyKey))
    const lookups: SubjectKey[] = []
    const batches: RowBatch[] = [{ seed: false, subjects: changed }]
    const feed: RowFeed = { take: async () => batches.shift() ?? { seed: false, subjects: new Set() }, settle: async () => undefined, rowOf: (key) => (lookups.push(key), rows.get(key)) }
    const evaluated: SubjectKey[][] = []
    const commands: string[] = []
    const runner = createSettleRunner({
      sources: { github: () => github, threads: () => threads, ledger: () => ledger, policy: () => policy, rowFeed: feed },
      holds: async () => true,
      threads: { command: async (threadId, verb) => (commands.push(`${verb}:${threadId}`), {}) },
      automation: { record: async (id, record) => void ledger.automation.push({ ...record, commandId: id }), mark: async () => undefined },
      newId: (() => { let n = 0; return () => `rec-${++n}` })(),
      now: () => new Date(T0),
      onEvaluate: (subjects) => evaluated.push([...subjects].sort()),
    })
    const pass = await runner.pass()
    expect(pass.settled.map((s) => s.threadId).sort()).toEqual(threads.map((t) => t.threadId).sort())
    expect(evaluated.flat().length).toBeGreaterThan(0)
    expect(new Set(evaluated.flat())).toEqual(changed)
    expect(new Set(lookups).size).toBeLessThanOrEqual(3)
    expect(lookups.every((key) => changed.has(key))).toBe(true)
  })
})
