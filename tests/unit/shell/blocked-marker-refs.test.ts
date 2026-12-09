import { describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.js'
import { DEFAULT_REPO_POLICY, type Sources } from '../../../src/core/model.js'
import { parseIssueMarker } from '../../../src/producer/common/issue-marker.js'
import type { Graph, GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import { unresolvedMarkerRefs } from '../../../src/producer/issue-graph/marker-refs.js'
import { issueFactsFromGraph } from '../../../packages/hub/src/github-read/github-source.js'

// docketship#313: a blocked marker's explicit `refs` decide what blocks the story; the reason text is only read when there are none.

const REPO = 'o/r'
const NOW = new Date('2026-10-09T12:00:00.000Z')
const DONE_WHEN = '## Done when\n- test: it works\n'
const marker = (json: Record<string, unknown>): string => `<!-- conductor: ${JSON.stringify(json)} -->\n${DONE_WHEN}`

function issue(number: number, change: Partial<GraphIssue> = {}): GraphIssue {
  return {
    number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body: DONE_WHEN, url: `https://github.com/${REPO}/issues/${number}`,
    updatedAt: '2026-10-08T00:00:00Z', createdAt: '2026-10-01T00:00:00Z', labels: [], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [], ...change,
  }
}

const epic = issue(1, { labels: ['epic'] })
const under = (number: number, change: Partial<GraphIssue> = {}): GraphIssue => issue(number, { parent: { number: 1, state: 'OPEN', labels: ['epic'] }, ...change })

function rowOf(graph: Graph, number: number) {
  const issues = issueFactsFromGraph(graph, { now: NOW })
  const sources: Sources = {
    github: { issues, prs: [], envs: [], problem: null },
    t3: { threads: [], problem: null },
    ledger: { launches: [], adopted: {}, snoozes: [], automation: [] },
    policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } },
  }
  const row = deriveRows(sources, NOW).rows.find((r) => r.key === `story:${REPO}#${number}`)
  if (row === undefined) throw new Error(`no row for #${number}`)
  return row
}

const story = marker({ status: 'blocked', refs: ['o/r#7'] })

describe('a blocked marker with explicit refs', () => {
  it('blocks the story while the ref is open, labelled Blocked on #7 in the waiting section', () => {
    const row = rowOf({ repo: REPO, defaultBranch: 'develop', issues: [epic, under(5, { body: story }), under(7)] }, 5)
    expect(row.state.facts).toMatchObject({ kind: 'blocked', refs: ['o/r#7'] })
    expect(row.presentation.section).toBe('waiting')
    expect(row.presentation.label).toBe('Blocked on #7')
  })

  it('reads Ready with no marker write once the ref closes, for the identical marker body', () => {
    const row = rowOf({ repo: REPO, defaultBranch: 'develop', issues: [epic, under(5, { body: story }), under(7, { state: 'CLOSED' })] }, 5)
    expect(row.state.facts.kind).toBe('ready')
  })

  it('uses the refs and ignores a different issue the reason names', () => {
    const body = marker({ status: 'blocked', reason: 'waiting on #8', refs: ['o/r#7'] })
    const row = rowOf({ repo: REPO, defaultBranch: 'develop', issues: [epic, under(5, { body }), under(7, { state: 'CLOSED' }), under(8)] }, 5)
    expect(row.state.facts.kind).toBe('ready')
  })

  it('reads a cross-repo ref from graph.markerRefs', () => {
    const body = marker({ status: 'blocked', refs: ['x/y#3'] })
    const open = rowOf({ repo: REPO, defaultBranch: 'develop', issues: [epic, under(5, { body })], markerRefs: { 'x/y#3': 'OPEN' } }, 5)
    expect(open.state.facts).toMatchObject({ kind: 'blocked', refs: ['x/y#3'] })
    const closed = rowOf({ repo: REPO, defaultBranch: 'develop', issues: [epic, under(5, { body })], markerRefs: { 'x/y#3': 'CLOSED' } }, 5)
    expect(closed.state.facts.kind).toBe('ready')
  })

  it('(#4487) blocks the story on a PR the hub has not looked up yet, so autostart does not press Start on it', () => {
    // A same-repo PR is not among graph.issues, and graph.markerRefs holds it only after the next backfill (moveMarkerRefs skips a ref the meta lacks).
    const body = marker({ status: 'blocked', reason: 'an open PR closes the blocker', refs: ['o/r#9'] })
    const row = rowOf({ repo: REPO, defaultBranch: 'develop', issues: [epic, under(5, { body })] }, 5)
    expect(row.state.facts).toMatchObject({ kind: 'blocked', refs: ['o/r#9'] })
  })

  it('(#4487) reads Ready once the backfill reports that PR closed', () => {
    const body = marker({ status: 'blocked', refs: ['o/r#9'] })
    const row = rowOf({ repo: REPO, defaultBranch: 'develop', issues: [epic, under(5, { body })], markerRefs: { 'o/r#9': 'CLOSED' } }, 5)
    expect(row.state.facts.kind).toBe('ready')
  })

  it('(#686) reads a marker with no refs as a hold with the reason as its text, even when the reason names an open issue', () => {
    const body = marker({ status: 'blocked', reason: 'waiting on #7' })
    const row = rowOf({ repo: REPO, defaultBranch: 'develop', issues: [epic, under(5, { body }), under(7)] }, 5)
    expect(row.state.facts).toMatchObject({ kind: 'held', why: { code: 'marker', text: 'waiting on #7' } })
  })

  it('reads a blocked marker with no refs and no issue in its reason as a hold', () => {
    const body = marker({ status: 'blocked', reason: 'waiting on legal' })
    const row = rowOf({ repo: REPO, defaultBranch: 'develop', issues: [epic, under(5, { body })] }, 5)
    expect(row.state.facts).toMatchObject({ kind: 'held' })
  })
})

describe('the marker parser and the ref lookup', () => {
  it('parses refs, ignoring entries that are not owner/repo#N and repeats', () => {
    const parsed = parseIssueMarker(marker({ status: 'blocked', refs: ['o/r#7', 'O/R#7', '#8', 5, 'x/y#3'] }))
    expect(parsed).toMatchObject({ kind: 'valid', status: 'blocked', refs: ['o/r#7', 'x/y#3'] })
  })

  it('asks the graph fetch to look up the cross-repo refs a blocked marker lists', () => {
    const graph: Graph = { repo: REPO, defaultBranch: 'develop', issues: [epic, under(5, { body: marker({ status: 'blocked', refs: ['x/y#3', 'o/r#7'] }) }), under(7)] }
    expect(unresolvedMarkerRefs(graph).map((r) => r.key)).toEqual(['x/y#3'])
  })
})
