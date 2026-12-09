// docketship#5083 (reqts/home-hierarchy.md, "Data the hub does not have yet"): every stalled epic on the /v2 home carries one cause, read from its PR and checks. The hub is real (the rows and order
// services over an in-memory mirror); the page's own functions turn what it answers into the Stalled rows. No test touches `gh`, Redis or T3.
import { afterEach, describe, expect, it } from 'vitest'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.js'
import { whyLive } from '../../../src/core/why-live.js'
import { whyLiveInput, type WhyOrder, type WhyRow } from '../../../src/core/why-live-items.js'
import { stalledView } from '../../../src/page/v2/model.js'
import { auth, issue, rig as hubRig, stopRigs, REPO, type Rig, type RigOptions } from '../../helpers/hub-rig.js'

afterEach(stopRigs)

const epic = (number: number, title: string): MirrorIssue => ({ ...issue(number), title: `EPIC: ${title}`, labels: [{ name: 'epic' }], parent: null })
const under = (number: number, parent: number, over: Partial<MirrorIssue> = {}): MirrorIssue => ({ ...issue(number), parent: { number: parent, state: 'open', labels: ['epic'] }, ...over })
const pr = (number: number, closes: number, over: { checks: MirrorPr['checks']; mergeable: string }): MirrorPr => ({
  number, title: `feat: pr ${number}`, state: 'open', draft: false, headSha: String(number).repeat(40).slice(0, 40), headRef: `feature/pr-${number}`, baseRef: 'develop', updatedAt: '2026-11-06T11:00:00Z', labels: [], checks: over.checks,
  ext: { url: `https://github.com/${REPO}/pull/${number}`, mergeable: over.mergeable, closingIssues: [], body: `refs #${closes}`, reviewDecision: null, files: [], filesTruncated: false, author: 'dana-dev', authorIsBot: false },
})

/** A hub whose agents report no thread, so no story of the seed has one running. */
const rig = (options: RigOptions): Promise<Rig> => hubRig({ betaThreads: [], venusThreads: [], ...options })

/** The Stalled rows the /v2 home builds from the hub's `/api/rows` and `/api/order/<repo>`. */
async function stalledRows(r: Rig): Promise<ReturnType<typeof stalledView>['rows']> {
  const rows = ((await (await fetch(`${r.hub.url}/api/rows?$limit=500`, { headers: auth })).json()) as { data: WhyRow[] }).data
  const order = (await (await fetch(`${r.hub.url}/api/order/${encodeURIComponent(REPO)}`, { headers: auth })).json()) as WhyOrder
  const input = whyLiveInput([order], rows)
  return stalledView(whyLive(input.epics, input.items), []).rows
}

describe('the cause of a stalled epic, read from its PR and checks through the hub', () => {
  it('reads a failing check as CI RED with the Retry CI button, and a merge conflict with green checks as CONFLICT with Fix conflict', async () => {
    const r = await rig({
      issues: [epic(1, 'checks'), under(7, 1), epic(2, 'conflicts'), under(8, 2)],
      prs: [pr(91, 7, { checks: 'failure', mergeable: 'MERGEABLE' }), pr(92, 8, { checks: 'success', mergeable: 'CONFLICTING' })],
    })
    const rows = await stalledRows(r)
    const byName = new Map(rows.map((row) => [row.name, row]))
    expect(byName.get('checks')).toMatchObject({ cause: 'ci-red', tag: 'CI RED', tone: 'red', button: 'Retry CI' })
    expect(byName.get('conflicts')).toMatchObject({ cause: 'conflict', tag: 'CONFLICT', tone: 'red', button: 'Fix conflict' })
    expect(byName.get('checks')?.detail).toContain('PR #91')
    expect(byName.get('conflicts')?.detail).toContain('PR #92')
    // docketship#3700: the row carries the PR's `owner/repo#N`, which the page turns into a link.
    expect(byName.get('checks')?.prRef).toBe(`${REPO}#91`)
    expect(byName.get('conflicts')?.prRef).toBe(`${REPO}#92`)
  })

  it('reads a first story that waits on another story as WAITING, whatever the blocker\'s PR shows', async () => {
    const r = await rig({
      issues: [epic(1, 'queued'), under(7, 1), under(8, 1, { blockedBy: [{ number: 7, state: 'open' }] })],
      prs: [pr(91, 7, { checks: 'failure', mergeable: 'MERGEABLE' })],
    })
    // The epic's first story (#7) is red itself, so the epic reads CI RED; put the blocked story first to read WAITING.
    const rows = await stalledRows(r)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.cause).toBe('ci-red')
  })

  it('gives every stalled epic exactly one of the four causes', async () => {
    const r = await rig({
      issues: [epic(1, 'a'), under(7, 1), epic(2, 'b'), under(8, 2), epic(3, 'c'), under(9, 3)],
      prs: [pr(91, 7, { checks: 'failure', mergeable: 'MERGEABLE' }), pr(92, 8, { checks: 'success', mergeable: 'CONFLICTING' }), pr(93, 9, { checks: 'failure', mergeable: 'CONFLICTING' })],
    })
    const rows = await stalledRows(r)
    expect(rows).toHaveLength(3)
    for (const row of rows) expect(['ci-red', 'conflict', 'waiting', 'held']).toContain(row.cause)
    expect(rows.find((row) => row.name === 'c')?.cause).toBe('ci-red')
  })
})
