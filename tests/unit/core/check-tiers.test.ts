// docketship#4081 (reqts/merge-batch.md, "Two check tiers"): with `checks.ready` set, a PR head's checks read only those contexts; `checks.batch` contexts never count on the PR head.
import { describe, expect, it } from 'vitest'
import { mergeLane } from '../../../src/core/automation.js'
import { readyChecks } from '../../../src/core/checks.js'
import { prFacts } from '../../../src/core/facts.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import type { PolicySnapshot, PrSnapshot, RepoPolicy, Row } from '../../../src/core/model.js'
import { prState } from '../../../packages/core/src/pr-state.js'

const NOW = new Date('2026-12-25T12:00:00.000Z')
const lowRisk: RepoPolicy = { ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: true }
const tiered: RepoPolicy = { ...lowRisk, checks: { ready: ['typecheck', 'lint'], batch: ['integration'] } }

const ok = (name: string) => ({ name, conclusion: 'SUCCESS', state: null })
const bad = (name: string) => ({ name, conclusion: 'FAILURE', state: null })
const running = (name: string) => ({ name, conclusion: null, state: null })
const status = (name: string, state: string) => ({ name, conclusion: null, state })

const prOf = (checks: PrSnapshot['checks'], checkContexts?: PrSnapshot['checkContexts']): PrSnapshot => ({
  key: 'pr:o/r#1', repo: 'o/r', number: 1, title: 'pr', url: 'https://github.com/o/r/pull/1', isDraft: false, checks, mergeable: 'MERGEABLE', reviewDecision: null, headRef: 'b', baseRef: 'develop',
  headSha: 'sha1', labels: [], createdAt: new Date(NOW.getTime() - 8 * 60 * 60_000).toISOString(), body: '', files: [], filesTruncated: false, closes: [], reviewedSha: null,
  ...(checkContexts === undefined ? {} : { checkContexts }),
})

describe('readyChecks (docketship#4081)', () => {
  it('reads success when every ready context passes and the batch context is absent', () => {
    expect(readyChecks(prOf('success', [ok('typecheck'), ok('lint')]), tiered.checks)).toBe('success')
  })

  it('leaves a failing batch context out of the verdict', () => {
    expect(readyChecks(prOf('failure', [ok('typecheck'), ok('lint'), bad('integration')]), tiered.checks)).toBe('success')
  })

  it('leaves a running batch context out of the verdict', () => {
    expect(readyChecks(prOf('pending', [ok('typecheck'), ok('lint'), running('integration')]), tiered.checks)).toBe('success')
  })

  it('leaves a context named in neither tier out of the verdict', () => {
    expect(readyChecks(prOf('failure', [ok('typecheck'), ok('lint'), bad('docketship/done-when')]), tiered.checks)).toBe('success')
  })

  it('reads failure when a ready context fails', () => {
    expect(readyChecks(prOf('failure', [bad('typecheck'), ok('lint')]), tiered.checks)).toBe('failure')
  })

  it('reads pending while a ready context runs or has not reported', () => {
    expect(readyChecks(prOf('pending', [ok('typecheck'), running('lint')]), tiered.checks)).toBe('pending')
    expect(readyChecks(prOf('success', [ok('typecheck')]), tiered.checks)).toBe('pending')
    expect(readyChecks(prOf('pending', [ok('typecheck'), status('lint', 'PENDING')]), tiered.checks)).toBe('pending')
  })

  it('keeps the rollup verdict when no ready tier is set, the contexts were not read, or the rollup is empty', () => {
    expect(readyChecks(prOf('failure', [bad('integration')]), undefined)).toBe('failure')
    expect(readyChecks(prOf('failure', [bad('integration')]), { batch: ['integration'] })).toBe('failure')
    expect(readyChecks(prOf('failure'), tiered.checks)).toBe('failure')
    expect(readyChecks(prOf('none', []), tiered.checks)).toBe('none')
  })
})

describe('row state with check tiers (docketship#4081)', () => {
  const rollupFailing = prOf('failure', [ok('typecheck'), ok('lint'), bad('integration')])

  it('reads auto for a PR whose ready contexts pass, whatever its batch context reads on the head', () => {
    expect(prFacts(prOf('success', [ok('typecheck'), ok('lint')]), [], tiered, NOW).kind).toBe('auto')
    expect(prFacts(rollupFailing, [], tiered, NOW).kind).toBe('auto')
    expect(prState({ pr: rollupFailing, closedIssues: [], policy: tiered }, NOW).kind).toBe('auto')
  })

  it('reads red for a PR whose ready context fails and checking while one runs', () => {
    expect(prFacts(prOf('failure', [bad('typecheck'), ok('lint')]), [], tiered, NOW).kind).toBe('red')
    expect(prFacts(prOf('pending', [ok('typecheck'), running('lint')]), [], tiered, NOW).kind).toBe('checking')
  })

  it('reads the whole rollup for a repo with no checks key, as before', () => {
    expect(prFacts(rollupFailing, [], lowRisk, NOW).kind).toBe('red')
    expect(prState({ pr: rollupFailing, closedIssues: [], policy: lowRisk }, NOW).kind).toBe('red')
  })

  it('derives the same facts as before for a repo with no checks key, whether or not the snapshot carries contexts', () => {
    const bare = (checks: PrSnapshot['checks']) => prOf(checks)
    for (const checks of ['success', 'failure', 'pending', 'none'] as const) {
      const withContexts = prOf(checks, [ok('typecheck'), bad('integration')])
      expect(prFacts(withContexts, [], lowRisk, NOW)).toEqual(prFacts(bare(checks), [], lowRisk, NOW))
      expect(prFacts(withContexts, [], DEFAULT_REPO_POLICY, NOW)).toEqual(prFacts(bare(checks), [], DEFAULT_REPO_POLICY, NOW))
    }
  })
})

describe('merge lane with check tiers (docketship#4081)', () => {
  const rowOf = (snap: PrSnapshot, policy: RepoPolicy): Row => ({
    key: snap.key, kind: 'pr', repo: snap.repo, title: snap.title, url: snap.url, state: { kind: 'idle', facts: prFacts(snap, [], policy, NOW), t3: 'ok' },
    presentation: { section: 'running', label: 'x', actions: [] }, annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }, hidden: false,
  })
  const lane = (snap: PrSnapshot, policy: RepoPolicy) => mergeLane({ rows: [rowOf(snap, policy)], prs: [snap], automation: [], policy: { repos: { 'o/r': policy } } as PolicySnapshot, now: NOW })

  it('offers a PR whose ready contexts pass although its batch context fails on the head', () => {
    const snap = prOf('failure', [ok('typecheck'), ok('lint'), bad('integration')])
    expect(lane(snap, tiered).actions.map((a) => a.subject)).toEqual([snap.key])
  })

  it('offers no PR whose ready context is still running, and none for a repo with no checks key whose rollup fails', () => {
    expect(lane(prOf('pending', [ok('typecheck'), running('lint')]), tiered).actions).toEqual([])
    expect(lane(prOf('failure', [ok('typecheck'), ok('lint'), bad('integration')]), lowRisk).actions).toEqual([])
  })
})
