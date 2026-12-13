import { describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.js'
import { DEFAULT_REPO_POLICY, type LaunchRecord, type Sources, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import type { Graph, GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import { issueFactsFromGraph } from '../../../packages/hub/src/github-read/github-source.js'

// docketship#26: a story card carries its Done-when progress (each line met or unmet) and its linked PRs with their state.

const REPO = 'o/r'
const KEY = `story:${REPO}#5`
const NOW = new Date('2026-11-27T12:00:00.000Z')
const iso = (offsetMs: number): string => new Date(NOW.getTime() + offsetMs).toISOString()
const MIN = 60_000

const issue = (number: number, change: Partial<GraphIssue> = {}): GraphIssue => ({
  number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body: '## Done when\n- `test:` it works\n', url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-26T00:00:00Z', createdAt: '2026-11-20T00:00:00Z', labels: [], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [], ...change,
})

const thread: ThreadFacts = {
  threadId: threadIdFor(KEY, 'u1'), createdAt: iso(-30 * MIN), updatedAt: iso(-1 * MIN), settledAt: iso(-5 * MIN), archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null,
  relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-30 * MIN), runId: null }],
  messages: [{ id: 'm9', role: 'assistant', createdAt: iso(-6 * MIN), text: 'Done.\n____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________', streaming: false, createdBy: null }],
  openUserInput: null, subagents: [],
}

const launch: LaunchRecord = {
  threadId: thread.threadId, subjectKey: KEY, kind: 'start', commandId: 'c1', attempts: 1, branch: null, createdAt: iso(-31 * MIN), attemptedAt: iso(-31 * MIN), sentAt: null,
  step: 'worktree', errorCode: null, errorText: null, dismissedAt: null,
}

/** The story row after its build thread settled saying the Done-when holds; the body and PR list are the caller's. */
function settledRow(body: string, prs: GraphIssue['prs']) {
  const epic = issue(1, { labels: ['epic'] })
  const story = issue(5, { body, prs, parent: { number: 1, state: 'OPEN', labels: ['epic'] } })
  const graph: Graph = { repo: REPO, defaultBranch: 'develop', issues: [epic, story] }
  const sources: Sources = {
    github: { issues: issueFactsFromGraph(graph, { now: NOW }), prs: [], envs: [], problem: null },
    t3: { threads: [thread], problem: null },
    ledger: { launches: [launch], adopted: {}, snoozes: [], automation: [] },
    policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } },
  }
  const row = deriveRows(sources, NOW).rows.find((r) => r.key === KEY)
  if (row === undefined) throw new Error('no story row')
  return row
}

const BODY = '## Done when\n\n- [x] `test:` the card lists each item\n- [ ] `test:` the card lists each PR\n- [ ] `owner:` apply the migration in production\n\n## Won\'t\n\n- no more\n\n## Related\n\n- none found: story progress o/r 5\n'
const pr = (number: number, state: 'OPEN' | 'CLOSED' | 'MERGED'): GraphIssue['prs'][number] => ({ number, state, baseRefName: 'develop', body: '' })

describe('docketship#26: a story card carries its Done-when progress and linked PR state', () => {
  it('marks each Done-when line met when its box is ticked and unmet when it is not', () => {
    const decision = settledRow(BODY, [pr(8, 'MERGED')]).presentation.decision
    expect(decision?.progress?.doneWhen).toEqual([
      { tag: 'test', text: 'the card lists each item', kind: 'build', met: true },
      { tag: 'test', text: 'the card lists each PR', kind: 'build', met: false },
      { tag: 'owner', text: 'apply the migration in production', kind: 'owner', met: false },
    ])
  })

  // A story with an open PR reads in-review and has no card of its own, so the open state is drawn from the page test.
  it('lists each linked PR with its number and its state: merged or closed', () => {
    const decision = settledRow(BODY, [pr(9, 'CLOSED'), pr(8, 'MERGED')]).presentation.decision
    expect(decision?.progress?.prs).toEqual([
      { number: 8, state: 'merged' },
      { number: 9, state: 'closed' },
    ])
  })

  it('reads a Done-when line with no checkbox as unmet', () => {
    const body = BODY.replace('- [x] `test:` the card lists each item', '- `test:` the card lists each item')
    expect(settledRow(body, []).presentation.decision?.progress?.doneWhen[0]).toMatchObject({ met: false })
  })
})
