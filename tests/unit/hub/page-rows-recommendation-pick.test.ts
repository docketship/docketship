// docketship#61 / #182: buildPageRows lays TypeSafe's pick over a card with no written recommendation: the recommendation names the picked option and carries the draft label; a card with no pick shows no recommendation; no card serves the read.
import { describe, expect, it } from 'vitest'
import { buildPageRows } from '../../../packages/hub/src/rows/page-rows.js'
import { issueFacts, prSnapshot, rowFeed } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const DRAFTED = 'drafted from the thread and PR'

function rowsOf(pickOf?: (read: unknown) => string | undefined) {
  const feed = rowFeed({
    issues: [issueFacts(REPO, 8, { title: 'Ship the app', labels: ['approved'] })],
    prs: [prSnapshot(REPO, 40, { body: 'Widens the channels to 6 mm.', checks: 'failure', closes: [`story:${REPO}#8`] })],
    threads: [], policy: { [REPO]: { risk: 'low' as const } },
  })
  const sources = feed.pageRows.sources()
  if (sources === null) throw new Error('no sources')
  return buildPageRows({
    rows: feed.pageRows.rows(), github: sources.github, project: () => '', threadUrlFor: () => null, laggingRepos: new Set(), now: sources.at,
    viewer: { login: 'example-owner', role: 'maintainer' },
    ...(pickOf === undefined ? {} : { recommendationPickOf: pickOf as never }),
  })
}

const prCard = (pickOf?: (read: unknown) => string | undefined) => rowsOf(pickOf).find((r) => r.key === `pr:${REPO}#40`)!.presentation.decision!

describe('buildPageRows with a TypeSafe pick', () => {
  it('leads a drafted card\'s recommendation with the option TypeSafe picked, keeps the draft label, and presses nothing', () => {
    const reads: unknown[] = []
    const d = prCard((read) => { reads.push(read); return 'close-pr' })
    const close = d.options.find((o) => o.op === 'close-pr')!
    expect(d.recommendation?.startsWith(`${close.label}. `)).toBe(true)
    expect(d.recommendation).not.toContain('Widens the channels to 6 mm')
    expect(d.recommendationDrafted).toBe(DRAFTED)
    expect(d.pick).toBeUndefined()
    expect(reads).toHaveLength(1)
    expect(reads[0]).toMatchObject({ prBody: 'Widens the channels to 6 mm.', question: d.question })
  })
  it('shows no recommendation, and no drafted label, when TypeSafe has no pick for the card', () => {
    const d = prCard(() => undefined)
    expect(d.recommendation).toBeUndefined()
    expect(d.recommendationDrafted).toBeUndefined()
  })
  it('shows no recommendation when the hub has no TypeSafe service, and never the template text', () => {
    const d = prCard()
    expect(d.recommendation).toBeUndefined()
    expect(JSON.stringify(d)).not.toMatch(/The PR says|The thread's last message says|The story is "/)
  })
  it('serves no card with the texts the pick read', () => {
    expect(prCard(() => 'close-pr').recommendationRead).toBeUndefined()
    expect(prCard().recommendationRead).toBeUndefined()
  })
})
