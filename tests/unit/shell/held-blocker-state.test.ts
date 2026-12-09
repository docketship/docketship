import { describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.js'
import { DEFAULT_REPO_POLICY, type Sources } from '../../../src/core/model.js'
import type { Graph, GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import { createGithubSource } from '../../../packages/hub/src/github-read/github-source.js'

// A blocked issue's `blockedBy` entry carries a copy of the blocker's state, refreshed only when the blocked issue is re-read. A blocker the snapshot holds supplies its own current state.

const NOW = new Date('2026-11-10T12:00:00.000Z')
const DONE_WHEN = '## Done when\n- test: it works\n'

function issue(number: number, change: Partial<GraphIssue> = {}): GraphIssue {
  return {
    number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body: DONE_WHEN, url: `https://github.com/o/r/issues/${number}`,
    updatedAt: '2026-11-09T00:00:00Z', createdAt: '2026-10-01T00:00:00Z', labels: ['approved'], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [], ...change,
  }
}

const epic = issue(1, { labels: ['epic'] })
const under = (number: number, change: Partial<GraphIssue> = {}): GraphIssue => issue(number, { parent: { number: 1, state: 'OPEN', labels: ['epic'] }, ...change })
const closedA = (repo: string, number: number): GraphIssue => issue(number, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-11-10T00:00:00Z' })
const blockedOn = (repository: string | undefined, number: number): GraphIssue['blockedBy'] => ({
  total: 1,
  nodes: [{ number, state: 'OPEN', ...(repository === undefined ? {} : { repository: { nameWithOwner: repository } }) } as never],
})

function rowsOf(graphs: Graph[]): { blockedBy: Array<{ ref: string; state: string }>; kind: string } {
  const snapshot = createGithubSource({ graphs: () => graphs.map((graph) => ({ repo: graph.repo, graph })), now: () => NOW }).snapshot()
  const sources: Sources = {
    github: snapshot,
    t3: { threads: [], problem: null },
    ledger: { launches: [], adopted: {}, snoozes: [], automation: [] },
    policy: { repos: { 'o/r': { ...DEFAULT_REPO_POLICY }, 'o/other': { ...DEFAULT_REPO_POLICY } } },
  }
  const facts = snapshot.issues.find((i) => i.key === 'story:o/r#6')
  const row = deriveRows(sources, NOW).rows.find((r) => r.key === 'story:o/r#6')
  return { blockedBy: (facts?.blockedBy ?? []).map((b) => ({ ref: b.ref, state: b.state })), kind: String((row?.state as { facts?: { kind?: string } } | undefined)?.facts?.kind) }
}

describe('a blocker the snapshot holds', () => {
  it('takes the held issue state in the same repo, so a closed blocker no longer blocks', () => {
    const graph: Graph = { repo: 'o/r', defaultBranch: 'develop', issues: [closedA('o/r', 5), issue(6, { blockedBy: blockedOn(undefined, 5) })] }
    const out = rowsOf([graph])
    expect(out.blockedBy).toEqual([{ ref: 'o/r#5', state: 'closed' }])
  })

  it('takes the held issue state in another served repo', () => {
    const other: Graph = { repo: 'o/other', defaultBranch: 'develop', issues: [closedA('o/other', 9)] }
    const graph: Graph = { repo: 'o/r', defaultBranch: 'develop', issues: [issue(6, { blockedBy: blockedOn('o/other', 9) })] }
    expect(rowsOf([graph, other]).blockedBy).toEqual([{ ref: 'o/other#9', state: 'closed' }])
  })

  it('keeps the embedded state for a blocker the snapshot does not hold', () => {
    const graph: Graph = { repo: 'o/r', defaultBranch: 'develop', issues: [issue(6, { blockedBy: blockedOn('o/gone', 9) })] }
    expect(rowsOf([graph]).blockedBy).toEqual([{ ref: 'o/gone#9', state: 'open' }])
  })

  it('leaves the story ready when the held blocker is closed', () => {
    const graph: Graph = { repo: 'o/r', defaultBranch: 'develop', issues: [epic, closedA('o/r', 5), under(6, { blockedBy: blockedOn(undefined, 5) })] }
    expect(rowsOf([graph]).kind).toBe('ready')
  })

  it('keeps the story blocked when the held blocker is open', () => {
    const graph: Graph = { repo: 'o/r', defaultBranch: 'develop', issues: [epic, under(5), under(6, { blockedBy: blockedOn(undefined, 5) })] }
    expect(rowsOf([graph]).kind).toBe('blocked')
  })
})
