// docketship#5065: a GitHub parent can live in another repo. Its number says nothing about the child's repo, so the graph holds no parent for such an issue.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { issueFactsFromGraph } from '../../../packages/hub/src/github-read/github-source.js'
import { fetchGraphAsync, fetchIssueAsync, GRAPH_QUERY } from '../../../src/producer/issue-graph/fetch.js'
import { fakeGitHub } from '../../helpers/fakes/github.js'

const NOW = new Date('2026-12-01T12:00:00Z')
const recorded = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'fixtures', 'producer', 'issue-graph', 'docketship.page.json'), 'utf8'))
const empty = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } }

/** One recorded issue node, renumbered, with no links but the ones `change` gives. */
const node = (number: number, change: Record<string, unknown> = {}) => ({
  ...structuredClone(recorded.data.repository.open.nodes[0]),
  number,
  title: `Issue ${number}`,
  state: 'OPEN',
  body: '## Done when\n\n- `cmd:` `pnpm test`\n',
  labels: { nodes: [] },
  parent: null,
  subIssues: { nodes: [], pageInfo: { hasNextPage: false } },
  blockedBy: { totalCount: 0, nodes: [] },
  comments: { nodes: [] },
  closedByPullRequestsReferences: { nodes: [] },
  ...change,
})
const parentIn = (nameWithOwner: string, number: number) => ({ number, state: 'OPEN', labels: { nodes: [{ name: 'epic' }] }, repository: { nameWithOwner } })
// No `epic` label: such an issue's `children` come from its sub-issues' `parent` field (an epic's come from its own sub-issue list, which names each repo).
const sameNumbered = node(12)

describe('docketship#5065: a GitHub parent in another repo', () => {
  it('the graph query asks for the parent\'s repo', () => {
    expect(GRAPH_QUERY).toMatch(/parent\{number state repository\{nameWithOwner\} labels/)
  })

  it('is not listed in the children of the same-numbered issue of the child\'s repo (graph facts)', async () => {
    const page = structuredClone(recorded)
    page.data.repository.open = { ...empty, nodes: [sameNumbered, node(5, { parent: parentIn('o/b', 12) }), node(6, { parent: parentIn('O/A', 12) })] }
    page.data.repository.closed = empty
    const { graph } = await fetchGraphAsync('o/a', fakeGitHub({ run: () => JSON.stringify(page) }), NOW)

    const facts = issueFactsFromGraph(graph, { now: NOW })

    // #6's parent is in this repo (GitHub's casing differs), so it stays a child; #5's parent is o/b#12.
    expect(facts.find((fact) => fact.number === 12)!.children.map((child) => child.ref)).toEqual(['o/a#6'])
    expect(graph.issues.find((issue) => issue.number === 5)!.parent).toBeNull()
  })

  it('is dropped by the one-issue read too', async () => {
    const answer = (parent: unknown) => JSON.stringify({ data: { repository: { issueOrPullRequest: { __typename: 'Issue', ...node(5, { parent }) } }, rateLimit: { cost: 1, remaining: 4999 } } })
    const read = async (parent: unknown) => {
      const result = await fetchIssueAsync('o/a', 5, fakeGitHub({ run: () => answer(parent) }))
      if (result.kind !== 'issue') throw new Error(`read ${result.kind}`)
      return result.issue.parent
    }

    expect(await read(parentIn('o/b', 12))).toBeNull()
    expect(await read(parentIn('o/a', 12))).toEqual({ number: 12, state: 'OPEN', labels: ['epic'] })
  })
})
