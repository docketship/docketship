import { describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.js'
import { DEFAULT_REPO_POLICY, type LaunchRecord, type Sources, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import type { Graph, GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import { acceptedItemComment } from '../../../src/core/review-items.js'
import { issueFactsFromGraph } from '../../../packages/hub/src/github-read/github-source.js'

// docketship#4633: an unticked owner line under `## Done when` or `## Done-when` holds a done-claimed story for the owner, even when a later section says `Done when:` again.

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
const MENTION = '## Guesses\n\n- Claude read the Done when: lines as written, and kept the first reading.\n'

describe('docketship#4633: a later "Done when:" mention does not hide an owner line', () => {
  it.each([
    ['- [ ] `owner:` x'],
    ['- [ ] owner: x'],
  ])('holds the done-claimed story for the owner: %s', (line) => {
    const body = `## Done when\n\n- [x] \`test:\` it works\n${line}\n\n## Won't\n\n- no more\n\n${MENTION}\n${RELATED}`
    const facts = settledRow(body).state.facts
    expect(facts).toMatchObject(held)
    expect(facts).not.toHaveProperty('autoClose')
  })

  // docketship#4757: a `Done when:` label under `## Handoff` is a thread's progress label, so it does not move the start.
  it.each([
    ['## Done when', 'Done when:'],
    ['## Done-when', 'Done when:'],
  ])('holds the story under "%s" when a "## Handoff" section has its own "%s" line', (heading, label) => {
    const body = `${heading}\n\n- [ ] owner: x\n\n## Handoff\n\n${label}\n- [x] \`test:\` it works\n\n${RELATED}`
    const facts = settledRow(body).state.facts
    expect(facts).toMatchObject(held)
    expect(facts).not.toHaveProperty('autoClose')
  })

  it('holds the story when a "## Handoff" label carries its progress on the same line', () => {
    const body = `## Done when\n\n- [ ] owner: x\n\n## Handoff\n\nDone when: 1 of 2 items hold\n\n${RELATED}`
    expect(settledRow(body).state.facts).toMatchObject(held)
  })

  it('reads a "## Done when" section written after "## Handoff"', () => {
    const body = `## Handoff\n\n- PR open\n\n## Done when\n\n- [ ] owner: x\n\n${MENTION}\n${RELATED}`
    expect(settledRow(body).state.facts).toMatchObject(held)
  })

  it('holds the story when the mention sits in a Stories bullet after the section', () => {
    const body = `## Done when\n\n- [ ] owner: x\n\n## Stories\n\n- #12 sets Done when: the page loads\n\n${RELATED}`
    expect(settledRow(body).state.facts).toMatchObject(held)
  })

  it('closes once the item has an accepted marker comment, with the mention below it', () => {
    const body = `## Done when\n\n- [ ] owner: x\n\n${MENTION}\n${RELATED}`
    expect(settledRow(body, [acceptedItemComment('x')]).state.facts).toMatchObject(closes)
  })

  it('closes a story whose only owner line is ticked', () => {
    const body = `## Done when\n\n- [x] owner: x\n\n${MENTION}\n${RELATED}`
    expect(settledRow(body).state.facts).toMatchObject(closes)
  })
})

describe('docketship#4633: a "## Done-when" heading opens the Done when section', () => {
  it.each([
    ['- [ ] owner: x'],
    ['- [ ] `owner:` x'],
    ['- `owner:` x'],
  ])('holds the done-claimed story for the owner: %s', (line) => {
    const body = `## Done-when\n\n- [x] \`test:\` it works\n${line}\n\n## Won't\n\n- no more\n\n${RELATED}`
    const facts = settledRow(body).state.facts
    expect(facts).toMatchObject(held)
    expect(facts).not.toHaveProperty('autoClose')
  })

  it('holds the story with a later mention as well', () => {
    const body = `## Done-when\n\n- [ ] owner: x\n\n${MENTION}\n${RELATED}`
    expect(settledRow(body).state.facts).toMatchObject(held)
  })
})
