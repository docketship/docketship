import { describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.js'
import { DEFAULT_REPO_POLICY, type LaunchRecord, type Sources, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import type { Graph, GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import { issueFactsFromGraph } from '../../../packages/hub/src/github-read/github-source.js'

// A hub store that holds a retired tracker's threads under `repo#N` keys must not join them to a new issue that reuses the number (docketship#184 read done-claimed from a thread of 2026-10-09).

const REPO = 'o/r'
const KEY = `story:${REPO}#5`
const NOW = new Date('2026-12-14T12:00:00.000Z')
const ISSUE_CREATED = '2026-12-14T00:00:00.000Z'
const RELATED = '## Related\n\n- none found: story related o/r 5\n'

const issue = (number: number, change: Partial<GraphIssue> = {}): GraphIssue => ({
  number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body: '## Done when\n- `test:` it works\n', url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: ISSUE_CREATED, createdAt: ISSUE_CREATED, labels: [], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [], ...change,
})

const finishedThread = (createdAt: string, serial: string): ThreadFacts => ({
  threadId: threadIdFor(KEY, serial), createdAt, updatedAt: createdAt, settledAt: createdAt, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null,
  relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [{ status: 'completed', ordinal: 1, requestedAt: createdAt, runId: null }],
  messages: [{ id: 'm9', role: 'assistant', createdAt, text: 'Done.\n____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________', streaming: false, createdBy: null }],
  openUserInput: null, subagents: [],
})

const launchOf = (thread: ThreadFacts): LaunchRecord => ({
  threadId: thread.threadId, subjectKey: KEY, kind: 'start', commandId: 'c1', attempts: 1, branch: null, createdAt: thread.createdAt, attemptedAt: thread.createdAt, sentAt: null,
  step: 'worktree', errorCode: null, errorText: null, dismissedAt: null,
})

function storyRow(thread: ThreadFacts, withLaunch: boolean, adopted = false) {
  const graph: Graph = {
    repo: REPO, defaultBranch: 'develop',
    issues: [issue(1, { labels: ['epic'] }), issue(5, { body: `## Done when\n\n- [x] \`test:\` it works\n\n## Won't\n\n- no more\n\n${RELATED}`, parent: { number: 1, state: 'OPEN', labels: ['epic'] } })],
  }
  const sources: Sources = {
    github: { issues: issueFactsFromGraph(graph, { now: NOW }), prs: [], envs: [], problem: null },
    t3: { threads: [thread], problem: null },
    ledger: { launches: withLaunch ? [launchOf(thread)] : [], adopted: adopted ? { [thread.threadId]: KEY } : {}, snoozes: [], automation: [] },
    policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } },
  }
  const row = deriveRows(sources, NOW).rows.find((r) => r.key === KEY)
  if (row === undefined) throw new Error('no story row')
  return row
}

describe('a thread older than its issue', () => {
  it.each([[true], [false]])('does not make the story done-claimed (launch record: %s)', (withLaunch) => {
    const facts = storyRow(finishedThread('2026-10-09T08:00:00.000Z', 'old'), withLaunch).state.facts
    expect(facts).not.toMatchObject({ need: 'done-claimed' })
  })

  // The agent reports every launched thread's `thread_subject` row as adopted, so on 2026-12-22 October threads of a retired tracker closed two stories a minute after they were filed.
  it.each([[true], [false]])('does not make the story done-claimed when the ledger lists it as adopted and it settled before the issue (launch record: %s)', (withLaunch) => {
    const facts = storyRow({ ...finishedThread('2026-10-09T08:00:00.000Z', 'old'), branch: 'story/E308-5-an-old-story' }, withLaunch, true).state.facts
    expect(facts).not.toMatchObject({ need: 'done-claimed' })
  })

  it('still attaches when the owner bound an older thread that settled after the issue was created', () => {
    const thread = { ...finishedThread('2026-12-13T06:00:00.000Z', 'hand'), branch: 'story/E308-5-this-story', settledAt: '2026-12-14T06:00:00.000Z' }
    expect(storyRow(thread, false, true).state.facts).toMatchObject({ kind: 'needs-owner', need: 'done-claimed' })
  })

  it('still attaches when the thread was created after the issue', () => {
    expect(storyRow(finishedThread('2026-12-14T06:00:00.000Z', 'new'), true).state.facts).toMatchObject({ kind: 'needs-owner', need: 'done-claimed' })
  })
})
