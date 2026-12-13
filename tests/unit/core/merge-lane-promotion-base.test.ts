// A release PR (develop -> main) is no stack parent: every feature PR targets develop, so reading develop as the release PR's head stalled the merge lane while the release waited for the owner.
import { describe, expect, it } from 'vitest'
import { mergeLane } from '../../../src/core/automation.js'
import { openBaseOf, prFacts } from '../../../src/core/facts.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import type { Facts, PrSnapshot, RepoPolicy, Row } from '../../../src/core/model.js'
import { createFullLookup } from '../../../src/core/source-lookup.js'

const NOW = new Date('2026-12-25T12:00:00.000Z')
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString()
const mergeTrue: RepoPolicy = { ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: true }

const prOf = (number: number, over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  key: `pr:o/r#${number}`, repo: 'o/r', number, title: 'pr', url: `https://github.com/o/r/pull/${number}`, isDraft: false, checks: 'success', mergeable: 'MERGEABLE',
  reviewDecision: null, headRef: `b${number}`, baseRef: 'develop', headSha: `sha${number}`, labels: [], createdAt: ago(8 * 3_600_000), body: '', files: [], filesTruncated: false, closes: [], reviewedSha: null, ...over,
})
const rowOf = (snap: PrSnapshot, facts: Facts): Row => ({
  key: snap.key, kind: 'pr', repo: snap.repo, title: snap.title, url: snap.url, state: { kind: 'idle', facts, t3: 'ok' },
  presentation: { section: 'running', label: 'x', actions: [] }, annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }, hidden: false,
})

const release = prOf(52, { headRef: 'develop', baseRef: 'main' })
const feature = prOf(60)

describe('a release PR is no stack parent', () => {
  it('openBaseOf finds no parent for a PR into develop while develop -> main is open', () => {
    expect(openBaseOf(feature, [release, feature])).toBeUndefined()
  })

  it('openBaseOf still finds a feature branch parent', () => {
    const child = prOf(61, { baseRef: 'b60' })
    expect(openBaseOf(child, [feature, child])?.number).toBe(60)
  })

  it('the merge lane merges a green PR into develop while the release PR waits', () => {
    const out = mergeLane({ rows: [rowOf(feature, prFacts(feature, [], mergeTrue, NOW))], prs: [release, feature], automation: [], now: NOW })
    expect(out.actions.map((a) => a.subject)).toEqual([feature.key])
  })

  it('the source lookup reads the same', () => {
    const lookup = createFullLookup({ github: { prs: [release, feature], issues: [] }, t3: { threads: [] }, ledger: { launches: [], automation: [], snoozes: [] } } as never)
    expect(lookup.openBaseOf(feature)).toBeUndefined()
  })
})
