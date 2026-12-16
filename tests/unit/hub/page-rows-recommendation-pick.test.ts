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

// docketship#209: After this names the option the card recommends. TypeSafe answers After this from every option, so a pick on one option can sit beside "After Start review: ..." of another.
describe('buildPageRows After this against the pick', () => {
  const afterOf = (op: string | undefined, after: string, blankOutcomes = false) => {
    const feed = rowFeed({
      issues: [issueFacts(REPO, 8, { title: 'Ship the app', labels: ['approved'] })],
      prs: [prSnapshot(REPO, 40, { body: 'Widens the channels to 6 mm.', checks: 'failure', closes: [`story:${REPO}#8`] })],
      threads: [], policy: { [REPO]: { risk: 'low' as const } },
    })
    const sources = feed.pageRows.sources()
    if (sources === null) throw new Error('no sources')
    const rows = buildPageRows({
      rows: feed.pageRows.rows(), github: sources.github, project: () => '', threadUrlFor: () => null, laggingRepos: new Set(), now: sources.at,
      viewer: { login: 'example-owner', role: 'maintainer' },
      recommendationPickOf: ((read: { options: Array<{ outcome: string }> }) => { if (blankOutcomes) for (const o of read.options) o.outcome = ''; return op }) as never,
      cardInsightOf: (() => ({ after })) as never,
    })
    const d = rows.find((r) => r.key === `pr:${REPO}#40`)!.presentation.decision!
    return { d, label: (name: string) => d.options.find((o) => o.op === name)!.label, outcome: (name: string) => d.options.find((o) => o.op === name)!.outcome }
  }

  it('replaces an After this that names another option with the picked option and its outcome', () => {
    const r = afterOf('close-pr', 'After Start review: a thread reviews the PR and reports back.')
    expect(r.d.after).toBe(`After ${r.label('close-pr')}: ${r.outcome('close-pr').replace(/\.$/, '')}.`)
  })

  it('replaces "The PR merges" when the pick is not Merge', () => {
    const r = afterOf('close-pr', 'The PR merges and closes #8.')
    expect(r.d.after?.startsWith(`After ${r.label('close-pr')}: `)).toBe(true)
  })

  it('keeps an After this that already names the picked option', () => {
    const r = afterOf('close-pr', 'After Close PR: the PR closes unmerged, and its change does not land.')
    expect(r.d.after).toBe('After Close PR: the PR closes unmerged, and its change does not land.')
  })

  // docketship#278: a picked option with no description has nothing to put after the colon, so the card prints no After this.
  it('drops an After this that names another option when the picked option has no outcome', () => {
    const r = afterOf('close-pr', 'After Start review: a thread reviews the PR and reports back.', true)
    expect(r.d.after).toBeUndefined()
  })

  it('keeps the After this the model chose when no option is picked', () => {
    expect(afterOf(undefined, 'After Start review: a thread reviews the PR.').d.after).toBe('After Start review: a thread reviews the PR.')
  })

  // docketship#284: a card with a deterministic `decision.pick` (such as `rerun-checks` on a stale-checker PR) sends `read.options: []` and `op: undefined`; a cached insight naming another option still gives way to `decision.pick`.
  it('replaces a cached After this naming another option when the card already carries a deterministic decision.pick', () => {
    const feed = rowFeed({
      issues: [issueFacts(REPO, 8, { title: 'Ship the app', labels: ['approved'] })],
      prs: [prSnapshot(REPO, 40, { body: 'Widens the channels to 6 mm.', checks: 'success', closes: [`story:${REPO}#8`], files: ['infra/main.ts'] })],
      threads: [], policy: { [REPO]: { risk: 'low' as const, mergeHold: { hold: [], holdPaths: ['infra/**'], labels: [] } } },
    })
    const sources = feed.pageRows.sources()!
    const rows = buildPageRows({
      rows: feed.pageRows.rows(), github: sources.github, project: () => '', threadUrlFor: () => null, laggingRepos: new Set(), now: sources.at,
      viewer: { login: 'example-owner', role: 'maintainer' },
      cardInsightOf: (() => ({ after: 'After Fix again: a new Fix thread works on what blocks this PR.' })) as never,
    })
    const d = rows.find((r) => r.key === `pr:${REPO}#40`)!.presentation.decision!
    expect(d.pick).toBe('review')
    expect(d.after?.startsWith('After Start review:')).toBe(true)
  })
})
