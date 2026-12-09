import { describe, expect, it } from 'vitest'
import { parseDoneCheckItems } from '../../../src/done-check/done-check.js'
import { storyFacts } from '../../helpers/story-oracle.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import { issueFactsFromGraph } from '../../../packages/hub/src/github-read/github-source.js'
import type { Graph, GraphIssue } from '../../../src/producer/issue-graph/schema.js'

// Repro for docketship#3484: a Done-when `cmd:` line that names no runnable command must make the row read Draft (need: define)
// with a detail that names the item number and the word. Today parseDoneCheckItems accepts the line and done-check runs its prose.

const REPO = 'o/r'
const NOW = new Date('2026-11-13T12:00:00.000Z')

function issue(number: number, change: Partial<GraphIssue> = {}): GraphIssue {
  return {
    number,
    title: `Issue ${number}`,
    state: 'OPEN',
    stateReason: null,
    body: '## Done when\n- test: it works\n\n## Related\n- none found: x\n',
    url: `https://github.com/${REPO}/issues/${number}`,
    updatedAt: '2026-11-12T00:00:00Z',
    createdAt: '2026-11-12T00:00:00Z',
    labels: [],
    author: { login: 'o', isBot: false, association: 'OWNER' },
    parent: null,
    blockedBy: { total: 0, nodes: [] },
    comments: [],
    prs: [],
    ...change,
  }
}

function disposition(doneWhen: string) {
  const body = `## Done when\n${doneWhen}\n\n## Related\n- none found: x\n`
  const graph: Graph = {
    repo: REPO,
    defaultBranch: 'develop',
    issues: [
      issue(1, { labels: ['epic'] }),
      issue(2, { body, parent: { number: 1, state: 'OPEN', labels: ['epic'] } }),
    ],
  }
  const facts = issueFactsFromGraph(graph, { now: NOW }).find((f) => f.number === 2)!
  return storyFacts(facts, DEFAULT_REPO_POLICY, NOW).disposition
}

describe('docketship#3484: a Done-when cmd: line that names no runnable command reads Draft', () => {
  const flagged: Array<[string, string, string]> = [
    ['#3448 original line: first word is an HTTP method', '- `cmd:` against the live hub after deploy, `GET /api/runway` lists 3 Claude accounts', 'GET'],
    ['prediction#1946: no code span, prose only', '- `cmd:` One status evaluator serves both Flux-launched jobs and hand-launched fleets, and the existing heartbeat tests still pass.', 'cmd item 1'],
    ['prediction#1539: the only span is the word GO', '- `cmd:` the Findings section answers every assumption row and ends with `GO` or `NO-GO` and the one-line reason.', 'GO'],
    ['docketship#3310: the span is a bare filename', '- `cmd:` `clean-mac.yml` passes on the PR head.', 'clean-mac.yml'],
  ]

  it.each(flagged)('%s', (_name, line, word) => {
    // Precondition: done-check reads the line as a cmd item, so it would run it at the PR head.
    expect(parseDoneCheckItems(`## Done when\n${line}\n`)).toHaveLength(1)
    const result = disposition(line)

    expect(result).toMatchObject({ kind: 'needs-owner', need: 'define' })
    const detail = (result as { detail?: string }).detail ?? ''
    expect(detail).toMatch(/Done-when cmd item 1/)
    expect(detail).toContain(word)
  })

  it('a valid cmd: line of each form adds no lint', () => {
    for (const line of ['- `cmd:` `pnpm typecheck` exits 0', '- `cmd:` `docketship verify-live <merge sha>` exits 0', '- `cmd:` `./scripts/x.sh` exits 0']) {
      expect(disposition(line)).not.toMatchObject({ kind: 'needs-owner', need: 'define' })
    }
  })
})
