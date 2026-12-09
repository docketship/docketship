// docketship#5280 (reqts/merge-press-behind-base.md, "Merge lane"): once the lane updated a PR's branch behind a strict base, no other PR of that base is offered while the updated head runs its checks.
import { describe, expect, it } from 'vitest'
import { mergeLane } from '../../../src/core/automation.js'
import { prFacts } from '../../../src/core/facts.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import type { AutomationRecord, Facts, PolicySnapshot, PrSnapshot, RepoPolicy, Row } from '../../../src/core/model.js'

const NOW = new Date('2026-12-25T12:00:00.000Z')
const MIN = 60_000
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString()
const mergeTrue: RepoPolicy = { ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: true }
const policy: PolicySnapshot = { repos: { 'o/r': mergeTrue } }

const prOf = (number: number, over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  key: `pr:o/r#${number}`, repo: 'o/r', number, title: 'pr', url: `https://github.com/o/r/pull/${number}`, isDraft: false, checks: 'success', mergeable: 'MERGEABLE',
  reviewDecision: null, headRef: `b${number}`, baseRef: 'develop', headSha: `sha${number}`, labels: [], createdAt: ago((8 * 60 - number) * MIN), body: '', files: [], filesTruncated: false, closes: [], reviewedSha: null, ...over,
})
const rowOf = (snap: PrSnapshot, facts: Facts): Row => ({
  key: snap.key, kind: 'pr', repo: snap.repo, title: snap.title, url: snap.url, state: { kind: 'idle', facts, t3: 'ok' },
  presentation: { section: 'running', label: 'x', actions: [] }, annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }, hidden: false,
})
/** One row per PR whose facts read `auto`; a PR with pending or red checks reads another state, so the lane gets no row for it. */
const autoRows = (prs: PrSnapshot[]): Row[] => prs.flatMap((snap) => { const facts = prFacts(snap, [], mergeTrue, NOW); return facts.kind === 'auto' ? [rowOf(snap, facts)] : [] })
/** The hub's record after the lane's `update-branch` call: keyed by the head the lane offered. */
const updated = (pr: PrSnapshot, oldHead: string, at = ago(2 * MIN)): AutomationRecord => ({ threadId: pr.key, rule: 'merge-updated', key: oldHead, value: null, at })
const lane = (prs: PrSnapshot[], automation: AutomationRecord[], now = NOW) => mergeLane({ rows: autoRows(prs), prs, automation, policy, now })

describe('merge lane after it updated a branch behind a strict base (docketship#5280)', () => {
  const next = prOf(2)

  it('offers no other PR of the base while the updated head runs its checks', () => {
    const running = prOf(1, { headSha: 'new1', checks: 'pending' })
    const out = lane([running, next], [updated(running, 'old1')])
    expect(out.actions).toEqual([])
    expect(out.queued.get(next.key)).toBe('#1 has an updated branch whose checks are running; one branch update at a time')
  })

  it('offers the next PR once the updated PR has merged or closed (it is no longer an open PR)', () => {
    const gone = prOf(1, { headSha: 'new1', checks: 'pending' })
    expect(lane([next], [updated(gone, 'old1')]).actions.map((a) => a.subject)).toEqual([next.key])
  })

  it('offers the next PR once the updated head fails a check', () => {
    const red = prOf(1, { headSha: 'new1', checks: 'failure' })
    expect(lane([red, next], [updated(red, 'old1')]).actions.map((a) => a.subject)).toEqual([next.key])
  })

  it('offers the updated PR first once its new head reads green, ahead of an older PR', () => {
    const green = prOf(3, { headSha: 'new3' })
    const older = prOf(2, { createdAt: ago(20 * 60 * MIN) })
    const out = lane([older, green], [updated(green, 'old3')])
    expect(out.actions.map((a) => a.subject)).toEqual([green.key])
    expect(out.queued.get(older.key)).toMatch(/one merge per repo per tick: #3 merges first/)
  })

  it('holds the repo while the branch has not moved yet, and does not offer the PR at the head it already offered', () => {
    const same = prOf(1, { headSha: 'old1' })
    const out = lane([same, next], [updated(same, 'old1')])
    expect(out.actions).toEqual([])
    expect(out.queued.get(same.key)).toBe('its branch is updating: GitHub has not moved its head yet')
    expect(out.queued.get(next.key)).toBe('#1 has an updated branch whose checks are running; one branch update at a time')
  })

  it('holds only the updated PR\'s base: a PR of another base of the repo is still offered', () => {
    const running = prOf(1, { headSha: 'new1', checks: 'pending' })
    const other = prOf(2, { baseRef: 'main' })
    expect(lane([running, other], [updated(running, 'old1')]).actions.map((a) => a.subject)).toEqual([other.key])
  })

  it('stops holding after an hour, so checks that never finish do not block the repo', () => {
    const running = prOf(1, { headSha: 'new1', checks: 'pending' })
    expect(lane([running, next], [updated(running, 'old1', ago(61 * MIN))]).actions.map((a) => a.subject)).toEqual([next.key])
  })

  it('reads only the newest record of the PR, so a second update holds from its own time', () => {
    const running = prOf(1, { headSha: 'new2', checks: 'pending' })
    const records = [updated(running, 'old1', ago(90 * MIN)), updated(running, 'new1', ago(3 * MIN))]
    expect(lane([running, next], records).actions).toEqual([])
  })
})
