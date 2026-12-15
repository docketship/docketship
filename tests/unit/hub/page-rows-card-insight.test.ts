// docketship#184: buildPageRows lays a card's insight (changes, risk, after) over its decision. A PR card's changes carries the diff stat from the PR snapshot with no model read; no served card carries the texts the read used.
import { describe, expect, it } from 'vitest'
import { buildPageRows } from '../../../packages/hub/src/rows/page-rows.js'
import type { CardInsight } from '../../../src/core/card-insight.js'
import { issueFacts, prSnapshot, rowFeed } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const STATS = [
  { path: 'src/a.ts', additions: 50, deletions: 1 },
  { path: 'src/b.ts', additions: 20, deletions: 1 },
  { path: 'tests/a.test.ts', additions: 10, deletions: 0 },
]

function prCard(insightOf?: (read: unknown) => CardInsight | undefined) {
  const feed = rowFeed({
    issues: [issueFacts(REPO, 8, { title: 'Ship the app', labels: ['approved'] })],
    prs: [prSnapshot(REPO, 40, { body: 'Widens the channels to 6 mm.', checks: 'failure', closes: [`story:${REPO}#8`], files: STATS.map((s) => s.path), fileStats: STATS })],
    threads: [], policy: { [REPO]: { risk: 'low' as const } },
  })
  const sources = feed.pageRows.sources()
  if (sources === null) throw new Error('no sources')
  const rows = buildPageRows({
    rows: feed.pageRows.rows(), github: sources.github, project: () => '', threadUrlFor: () => null, laggingRepos: new Set(), now: sources.at,
    viewer: { login: 'example-owner', role: 'maintainer' },
    ...(insightOf === undefined ? {} : { cardInsightOf: insightOf as never }),
  })
  return rows.find((r) => r.key === `pr:${REPO}#40`)!.presentation.decision!
}

describe('buildPageRows with a card insight', () => {
  it('gives a PR card the diff stat from the snapshot with no model read', () => {
    expect(prCard().changes).toBe('3 files, +80 −2')
  })
  it('lays the insight the read kept over the card, and keeps the diff stat in changes', () => {
    const risk = { level: 'low' as const, reversible: true, reason: '3 files; CI is red.' }
    const d = prCard(() => ({ changes: 'Widens the channels to 6 mm. 3 files, +80 −2.', risk, after: 'The thread fixes the checks.' }))
    expect(d.changes).toBe('Widens the channels to 6 mm. 3 files, +80 −2.')
    expect(d.risk).toEqual(risk)
    expect(d.after).toBe('The thread fixes the checks.')
  })
  it('leaves risk and after unset when the read kept nothing, and keeps the diff stat', () => {
    const d = prCard(() => undefined)
    expect(d.changes).toBe('3 files, +80 −2')
    expect(d.risk).toBeUndefined()
    expect(d.after).toBeUndefined()
  })
  it('serves no card with the texts the read used', () => {
    expect(prCard(() => ({})).recommendationRead).toBeUndefined()
  })
  // docketship#220: the insight lays over the card after the second-person pass, so the served card writes the owner as you.
  it('writes the owner as you in the insight a read laid over the card', () => {
    const d = prCard(() => ({ changes: "The owner's step changes the channels to 6 mm.", after: 'The owner merges the PR.' }))
    expect(d.changes).toBe('Your step changes the channels to 6 mm.')
    expect(d.after).toBe('You merge the PR.')
    expect(JSON.stringify(d)).not.toMatch(/\bthe owner\b/i)
  })
})
