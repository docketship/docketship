import { describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.js'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type LaunchRecord, type Sources, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import type { Graph, GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import { issueFactsFromGraph } from '../../../packages/hub/src/github-read/github-source.js'

// A retry the hub recorded but that never brought a new launch read "Retrying after: ..." in the running section for good: one story since 2026-12-09, and one that had closed on 2026-12-06.

const REPO = 'o/r'
const KEY = `story:${REPO}#5` as const
const RETRIED = '2026-12-14T10:00:00.000Z'
const after = (minutes: number): Date => new Date(Date.parse(RETRIED) + minutes * 60_000)
const FAILED_AT = '2026-12-14T09:59:00.000Z'

const issue = (number: number, change: Partial<GraphIssue> = {}): GraphIssue => ({
  number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body: "## Done when\n\n- `test:` it works\n\n## Won't\n\n- no more\n\n## Related\n\n- none found: story related o/r 5\n", url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-12-14T00:00:00.000Z', createdAt: '2026-12-13T00:00:00.000Z', labels: [], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [], ...change,
})
const threadId = threadIdFor(KEY, 'one')
const retry: AutomationRecord = { threadId, rule: 'retry', key: KEY, value: null, at: RETRIED, status: 'sent' }

/** A thread that ended with no outcome five hours before the retry. */
const stopped: ThreadFacts = {
  threadId, createdAt: '2026-12-14T04:00:00.000Z', updatedAt: '2026-12-14T05:00:00.000Z', settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: 'story/E-5-x',
  relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [{ status: 'completed', ordinal: 1, requestedAt: '2026-12-14T04:00:00.000Z', runId: null }],
  messages: [{ id: 'm1', role: 'assistant', createdAt: '2026-12-14T05:00:00.000Z', text: 'I read the files.', streaming: false, createdBy: null }], openUserInput: null, subagents: [],
}
/** A launch T3 never listed. */
const unlisted: LaunchRecord = {
  threadId, subjectKey: KEY, kind: 'start', commandId: 'c1', attempts: 1, branch: null, createdAt: FAILED_AT, attemptedAt: FAILED_AT, sentAt: null, step: 'worktree', errorCode: 'not-listed', errorText: null, dismissedAt: null,
}

function derived(now: Date, given: { thread?: ThreadFacts; launch?: LaunchRecord; closed?: boolean }) {
  const story = issue(5, { parent: { number: 1, state: 'OPEN', labels: ['epic'] }, ...(given.closed === true ? { state: 'CLOSED' as const, stateReason: 'COMPLETED' as const, closedAt: '2026-12-14T06:00:00.000Z' } : {}) })
  const graph: Graph = { repo: REPO, defaultBranch: 'develop', issues: [issue(1, { labels: ['epic'] }), story] }
  const sources: Sources = {
    github: { issues: issueFactsFromGraph(graph, { now }), prs: [], envs: [], problem: null },
    t3: { threads: given.thread === undefined ? [] : [given.thread], problem: null },
    ledger: { launches: given.launch === undefined ? [] : [given.launch], adopted: {}, snoozes: [], automation: [retry] },
    policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } },
  }
  const out = deriveRows(sources, now)
  const row = out.rows.find((r) => r.key === KEY)
  if (row === undefined) throw new Error('no story row')
  return { p: row.presentation, out }
}

describe('a recorded retry that brought no launch', () => {
  it.each([
    ['a thread that stopped without an ending', { thread: stopped }],
    ['a launch T3 never listed', { launch: unlisted }],
  ] as const)('reaches the owner 30 minutes on, after %s', (_what, given) => {
    const { p } = derived(after(31), given)
    expect(p.section).toBe('needs-you')
    expect(p.label).toMatch(/^Retried once, stuck again/)
    expect(p.actions.some((a) => a.op === 'start-new' || a.op === 'retry')).toBe(true)
  })

  it('reads as retrying before that, and the row is due again at the 30 minutes', () => {
    const { p, out } = derived(after(29), { thread: stopped })
    expect(p).toMatchObject({ section: 'running', label: 'Retrying after: Stopped without an ending' })
    expect(out.nextChangeAt).toBe(after(30).toISOString())
  })

  it('reads as done, with no retry or restart, once the story is closed and the owner has opened the thread', () => {
    for (const minutes of [5, 31]) {
      const { p } = derived(after(minutes), { thread: { ...stopped, lastVisitedAt: '2026-12-14T07:00:00.000Z' }, closed: true })
      expect(p).toMatchObject({ section: 'done', label: 'Done, thread still open' })
      expect(p.actions.map((a) => a.op)).toContain('settle')
      expect(p.actions.map((a) => a.op)).not.toContain('start-new')
    }
  })

  it('still shows a closed story whose thread the owner has not opened', () => {
    expect(derived(after(5), { thread: stopped, closed: true }).p).toMatchObject({ section: 'needs-you', label: 'Done, not yet seen' })
  })
})
