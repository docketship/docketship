import { describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.js'
import { DEFAULT_REPO_POLICY, type LaunchRecord, type Sources, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import type { Graph, GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import { acceptedItemComment } from '../../../src/core/review-items.js'
import { issueFactsFromGraph } from '../../../packages/hub/src/github-read/github-source.js'

// docketship#4630: an unticked `- [ ] owner: x` line in the Done-when, with no backticks, holds a done-claimed story for the owner.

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

/** The story row after its build thread settled saying the Done-when holds. */
function settledRow(body: string, comments: string[] = []) {
  const epic = issue(1, { labels: ['epic'] })
  const story = issue(5, { body, comments, parent: { number: 1, state: 'OPEN', labels: ['epic'] } })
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

const held = { kind: 'needs-owner', need: 'done-claimed', detail: expect.stringContaining('unaccepted owner: Done-when item') }
const closes = { kind: 'needs-owner', need: 'done-claimed', autoClose: true }
const RELATED = '## Related\n\n- none found: story related o/r 5\n'
const doneWhen = (...lines: string[]): string => `## Done when\n\n${lines.join('\n')}\n\n## Won't\n\n- no more\n\n${RELATED}`

describe('docketship#4630: an owner line with a checkbox and no backticks', () => {
  it.each([
    ['- [ ] owner: x'],
    ['- [ ] James: x'],
    ['* [ ] owner: x'],
    ['  - [ ] owner: x'],
  ])('holds the done-claimed story for the owner: %s', (line) => {
    const facts = settledRow(doneWhen('- [x] `test:` it works', line)).state.facts
    expect(facts).toMatchObject(held)
    expect(facts).not.toHaveProperty('autoClose')
  })

  it('holds the story under an inline Done when: line', () => {
    expect(settledRow(`Done when:\n\n- [ ] owner: x\n\n${RELATED}`).state.facts).toMatchObject(held)
  })

  it('leaves a ticked bare line as it read before, so it adds no item', () => {
    expect(settledRow(doneWhen('- [x] owner: x', '- [X] James: y')).state.facts).toMatchObject(closes)
  })

  it('does not count a progress copy under ## Handoff', () => {
    const body = `${doneWhen('- [x] `test:` it works')}\n## Handoff\n\n- [ ] owner: x, still open\n`
    expect(settledRow(body).state.facts).toMatchObject(closes)
  })

  it('closes once the bare item has an accepted marker comment', () => {
    expect(settledRow(doneWhen('- [ ] owner: x'), [acceptedItemComment('x')]).state.facts).toMatchObject(closes)
  })
})
