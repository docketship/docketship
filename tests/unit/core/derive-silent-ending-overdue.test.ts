import { describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.js'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type PrSnapshot, type Sources, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import type { Graph, GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import { issueFactsFromGraph } from '../../../packages/hub/src/github-read/github-source.js'

// docketship#314: a row whose thread ended with no outcome read "Ended, nudging" in the running section for weeks: a nudge already recorded for its newest reply, or a T3 compaction as its newest message, meant none was ever due again.

const REPO = 'o/r'
const EPIC = `epic:${REPO}#5`
const ENDED = '2026-12-14T06:00:00.000Z'
const after = (minutes: number): Date => new Date(Date.parse(ENDED) + minutes * 60_000)

const issue: GraphIssue = {
  number: 5, title: 'EPIC: five', state: 'OPEN', stateReason: null, body: '## Done when\n\n- `owner:` the owner reads it\n', url: `https://github.com/${REPO}/issues/5`,
  updatedAt: '2026-12-14T00:00:00.000Z', createdAt: '2026-12-14T00:00:00.000Z', labels: ['epic'], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [],
}

const message = (id: string, role: 'assistant' | 'user', text: string): ThreadFacts['messages'][number] => ({ id, role, createdAt: ENDED, text, streaming: false, createdBy: null })
const threadId = threadIdFor(EPIC, 'one')
const silentThread = (extra: ThreadFacts['messages'] = []): ThreadFacts => ({
  threadId, createdAt: '2026-12-14T05:00:00.000Z', updatedAt: ENDED, settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null,
  relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [{ status: 'completed', ordinal: 1, requestedAt: '2026-12-14T05:00:00.000Z', runId: null }],
  messages: [message('m1', 'assistant', 'I read the files.'), ...extra], openUserInput: null, subagents: [],
})
const nudge: AutomationRecord = { threadId, rule: 'nudge', key: 'm1', value: null, at: ENDED, status: 'sent' }

function rowAt(now: Date, thread: ThreadFacts, automation: AutomationRecord[] = []) {
  const graph: Graph = { repo: REPO, defaultBranch: 'develop', issues: [issue] }
  const sources: Sources = {
    github: { issues: issueFactsFromGraph(graph, { now }), prs: [], envs: [], problem: null },
    t3: { threads: [thread], problem: null },
    ledger: { launches: [], adopted: {}, snoozes: [], automation },
    policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } },
  }
  const derived = deriveRows(sources, now)
  const row = derived.rows.find((r) => r.key === EPIC)
  if (row === undefined) throw new Error('no epic row')
  return { row, derived }
}

describe('a thread that ended with no outcome (#314)', () => {
  it.each([
    ['no nudge record', silentThread(), []],
    ['a sent nudge on its newest reply', silentThread(), [nudge]],
    ['a T3 compaction as its newest message', silentThread([message('idle-compact:1', 'user', '/compact')]), []],
  ] as const)('leaves the running section and offers a restart two hours on, with %s', (_what, thread, automation) => {
    const { presentation } = rowAt(after(121), thread, [...automation]).row
    expect(presentation.section).not.toBe('running')
    expect(presentation.label).not.toMatch(/nudging/i)
    expect(presentation.actions.map((a) => a.op)).toContain('start-new')
  })

  it('does the same for a red PR row', () => {
    const key = `pr:${REPO}#7` as const
    const pr = {
      key, repo: REPO, number: 7, title: 'PR 7', url: `https://github.com/${REPO}/pull/7`, isDraft: false, checks: 'failure', mergeable: 'MERGEABLE', reviewDecision: null, headRef: 'feature/7', baseRef: 'develop',
      headSha: 'a'.repeat(40), labels: [], createdAt: '2026-12-14T00:00:00.000Z', body: '', closes: [], author: 'someone', updatedAt: ENDED, checksAt: null, reviewedSha: null, files: [],
    } as unknown as PrSnapshot
    const thread = { ...silentThread(), threadId: threadIdFor(key, 'one') }
    const presentationAt = (now: Date) => deriveRows({
      github: { issues: [], prs: [pr], envs: [], problem: null }, t3: { threads: [thread], problem: null }, ledger: { launches: [], adopted: {}, snoozes: [], automation: [] }, policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } },
    }, now).rows.find((r) => r.key === key)?.presentation
    expect(presentationAt(after(119))?.label).toBe('Ended, nudging')
    const late = presentationAt(after(121))
    expect(late?.section).not.toBe('running')
    expect(late?.label).not.toMatch(/nudging/i)
    expect(late?.actions.some((a) => ['start-new', 'fix', 'close-pr'].includes(a.op))).toBe(true)
  })

  it('still reads "Ended, nudging" while a nudge can be on its way', () => {
    expect(rowAt(after(119), silentThread()).row.presentation).toMatchObject({ section: 'running', label: 'Ended, nudging' })
  })
})
