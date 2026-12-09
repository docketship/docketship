// docketship#94: rows the github source reads from the issue graph give a story with an open blocked_by dependency a blocked row that does not list Start.
// docketship#2273: split from classifier-rows.test.ts, whose Start press on this row moved to tests/integration/hub/row-launch-gates.test.ts.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { fetchGraphAsync } from '../../src/producer/issue-graph/fetch.js'
import { createGithubSource } from '../../packages/hub/src/github-read/github-source.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { rowFeed } from '../helpers/row-feed.js'

const REPO = 'example-owner/docketship'
const fixture = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'producer', 'issue-graph', 'docketship.page.json')

describe('a story with an open blocked_by dependency (docketship#94)', () => {
  it('reads as a blocked row that names the dependency and lists no Start', async () => {
    const graph = (await fetchGraphAsync(REPO, fakeGitHub({ run: () => readFileSync(fixture, 'utf8') }))).graph
    graph.repo = REPO
    const story = graph.issues.find((i) => i.number === 104)!
    story.labels.push('approved')
    // The recorded #105 body says `after: BRIEF-2 (#104)`, which would make a cycle with the edit below.
    graph.issues.find((i) => i.number === 105)!.body = '## Done when\n- it works\n'
    story.body = '## Done when\n- it works\n'
    story.blockedBy = { total: 1, nodes: [{ number: 105, state: 'OPEN' }] }
    const now = new Date('2026-10-07T12:00:00Z')
    const snapshot = createGithubSource({ graphs: () => [{ repo: REPO, graph }], now: () => now }).snapshot()
    const feed = rowFeed({ issues: snapshot.issues, now: () => now })
    const row = feed.automation.row(`story:${REPO}#104`)
    expect(row?.state.facts).toMatchObject({ kind: 'blocked', refs: [`${REPO}#105`] })
    expect(row?.presentation.label).toBe('Blocked on #105')
    expect(row?.presentation.actions.map((a) => a.op)).not.toContain('start')
  })
})
