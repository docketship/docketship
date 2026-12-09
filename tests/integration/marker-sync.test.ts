import { describe, expect, it } from 'vitest'
import { createMarkerSync, MARKER_SYNC_WINDOW_DAYS } from '../../src/github-writes/marker-sync.js'
import { storyMarkerOf } from '../../src/producer/common/status-comment.js'
import type { Graph, GraphIssue } from '../../src/producer/issue-graph/schema.js'
import { FakeIssuesGithub } from '../helpers/fake-issues-gh.js'

// #685: closing or reopening an issue never touched its status, so 205 closed issues read `active` and a reopened epic kept `done`. The bridge now
// writes the status of an issue it sees closed and clears a done/dropped status on one it sees open. #897: the status is a `docketship:status` comment; the
// issue body (here still carrying the legacy `<!-- conductor: -->` marker) is never PATCHed.

const REPO = 'acme/widgets'
const NOW = new Date('2026-10-16T12:00:00.000Z')
const DAY = 86_400_000
const ago = (days: number): string => new Date(NOW.getTime() - days * DAY).toISOString()
const marker = (status: string): string => `<!-- conductor: {"status":"${status}"} -->`
const BODY = '## Done when\n\n- `test:` it works\n\n'

function issue(number: number, over: Partial<GraphIssue>): GraphIssue {
  return {
    number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body: BODY, url: `https://github.com/${REPO}/issues/${number}`,
    updatedAt: ago(1), createdAt: ago(30), labels: [], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [], ...over,
  }
}

/** One GitHub for the sync's reads and writes, and a graph the bridge holds of it (as the fake is when the graph was read). */
function setup(issues: Array<{ graph: GraphIssue; reason?: 'completed' | 'not_planned' | 'duplicate' | 'reopened' | null }>) {
  const github = new FakeIssuesGithub()
  for (const { graph, reason } of issues) {
    github.add({ repo: REPO, number: graph.number, state: graph.state === 'OPEN' ? 'open' : 'closed', stateReason: reason ?? null, body: graph.body })
  }
  const graph: Graph = { repo: REPO, defaultBranch: 'develop', issues: issues.map((i) => i.graph) }
  const warnings: string[] = []
  const sync = createMarkerSync({ graphs: () => [graph], gh: github.gh, now: () => NOW, warn: (m) => warnings.push(m) })
  const status = (number: number): string | null => {
    const found = github.find(REPO, number)
    const parsed = storyMarkerOf(found.body, (found.comments ?? []).map((c) => c.body))
    return parsed.kind === 'valid' ? parsed.status : null
  }
  return { github, sync, status, warnings }
}

describe('marker sync, issue closed', () => {
  it('rewrites an active marker to done on an issue closed as completed, keeping the rest of the body', async () => {
    const { github, sync, status } = setup([{ graph: issue(5, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: ago(0.5), body: `${BODY}${marker('active')}\n` }), reason: 'completed' }])
    await sync.reconcile()
    expect(status(5)).toBe('done')
    expect(github.find(REPO, 5).body).toBe(`${BODY}${marker('active')}\n`)
    expect(github.patches).toHaveLength(0)
    expect(github.statusComments(REPO, 5)).toHaveLength(1)
  })

  it('rewrites the marker to dropped for not_planned and for duplicate', async () => {
    const { sync, status } = setup([
      { graph: issue(6, { state: 'CLOSED', stateReason: 'NOT_PLANNED', closedAt: ago(0.5), body: `${BODY}${marker('ready')}\n` }), reason: 'not_planned' },
      { graph: issue(7, { state: 'CLOSED', stateReason: 'DUPLICATE', closedAt: ago(0.5), body: `${BODY}${marker('active')}\n` }), reason: 'duplicate' },
    ])
    await sync.reconcile()
    expect([status(6), status(7)]).toEqual(['dropped', 'dropped'])
  })

  it('appends a done marker to a closed issue with none', async () => {
    const { sync, status } = setup([{ graph: issue(8, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: ago(0.5) }), reason: 'completed' }])
    await sync.reconcile()
    expect(status(8)).toBe('done')
  })

  it('writes nothing when the marker already reads done or dropped', async () => {
    const { github, sync } = setup([
      { graph: issue(9, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: ago(0.5), body: `${BODY}${marker('done')}\n` }), reason: 'completed' },
      { graph: issue(10, { state: 'CLOSED', stateReason: 'NOT_PLANNED', closedAt: ago(0.5), body: `${BODY}${marker('dropped')}\n` }), reason: 'not_planned' },
    ])
    await sync.reconcile()
    expect(github.calls).toHaveLength(0)
  })

  it(`leaves an issue closed more than ${MARKER_SYNC_WINDOW_DAYS} days ago to the backfill command`, async () => {
    const { github, sync } = setup([{ graph: issue(11, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: ago(MARKER_SYNC_WINDOW_DAYS + 1), body: `${BODY}${marker('active')}\n` }), reason: 'completed' }])
    await sync.reconcile()
    expect(github.calls).toHaveLength(0)
  })

  it('reads the issue live first, so a graph that lags a reopen does not write done onto an open issue', async () => {
    const { github, sync, status } = setup([{ graph: issue(12, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: ago(0.5), body: `${BODY}${marker('active')}\n` }), reason: 'completed' }])
    const live = github.find(REPO, 12)
    live.state = 'open'
    live.stateReason = 'reopened'
    await sync.reconcile()
    expect(github.patches).toHaveLength(0)
    expect(status(12)).toBe('active')
  })
})

describe('marker sync, issue reopened', () => {
  it('removes a done marker from an open issue', async () => {
    const { github, sync, status } = setup([{ graph: issue(1, { labels: ['epic'], body: `${BODY}${marker('done')}\n` }), reason: 'reopened' }])
    await sync.reconcile()
    expect(status(1)).toBeNull()
    expect(github.find(REPO, 1).body).toBe(`${BODY}${marker('done')}\n`)
    expect(github.patches).toHaveLength(0)
  })

  it('removes a dropped marker from an open issue, however long it has been open', async () => {
    const { sync, status } = setup([{ graph: issue(2, { updatedAt: ago(90), body: `${BODY}${marker('dropped')}\n` }) }])
    await sync.reconcile()
    expect(status(2)).toBeNull()
  })

  it('keeps a done marker on an open issue whose merged PR leaves a James: item to accept', async () => {
    const body = `## Done when\n\n- \`James:\` the button shows\n\n${marker('done')}\n`
    const { github, sync } = setup([{ graph: issue(4, { body, prs: [{ number: 40, state: 'MERGED', baseRefName: 'develop', body: 'Closes #4' }] }) }])
    await sync.reconcile()
    expect(github.calls).toHaveLength(0)
  })

  it('keeps an active marker on an open issue', async () => {
    const { github, sync } = setup([{ graph: issue(3, { body: `${BODY}${marker('active')}\n` }) }])
    await sync.reconcile()
    expect(github.calls).toHaveLength(0)
  })
})

describe('marker sync, passes', () => {
  it('reads and writes an issue once, however many passes the graph stays the same', async () => {
    const { github, sync } = setup([{ graph: issue(5, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: ago(0.5), body: `${BODY}${marker('active')}\n` }), reason: 'completed' }])
    await sync.reconcile()
    const calls = github.calls.length
    await sync.reconcile()
    expect(github.calls).toHaveLength(calls)
  })

  it('warns once and does not throw when a write fails, then writes the other issues', async () => {
    const { github, sync, status, warnings } = setup([
      { graph: issue(5, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: ago(0.5), body: `${BODY}${marker('active')}\n` }), reason: 'completed' },
      { graph: issue(6, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: ago(0.5), body: `${BODY}${marker('active')}\n` }), reason: 'completed' },
    ])
    github.failPatch.set(5, 'gh: Resource not accessible (HTTP 403)')
    await sync.reconcile()
    await sync.reconcile()
    expect(status(5)).toBe('active')
    expect(status(6)).toBe('done')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(`${REPO}#5`)
  })
})
