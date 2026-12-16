// docketship#4563 (reqts/merge-batch.md, "Two check tiers"): every reader of a PR head's rollup reads it through the repo's `checks` tiers, not only the row derive and the merge lane (#4081).
// A repo whose `checks.ready` passes and whose `checks.batch` context fails on the head reads green in the wake fingerprint, the Fix scan, the attempt group, the AI picks and the reviewer nudge.
import { describe, expect, it } from 'vitest'
import { attemptPrOf, deriveGroup } from '../../../src/core/attempt-group.js'
import type { GroupRecord } from '../../../src/core/attempt-group.js'
import { withReadyChecks } from '../../../src/core/checks.js'
import { prDecisionInput } from '../../../src/core/decision.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import type { AutomationRecord, PrSnapshot, RepoPolicy, Row, Work } from '../../../src/core/model.js'
import { reviewerNudgeOf } from '../../../src/core/reviewer-nudge.js'
import { progressFingerprint } from '../../../src/core/wake-gate.js'
import { fixDecisionsOf, pickAiFixes, pickAiReviews, pickFixRetries, redOrConflictingPrs, type FixInput } from '../../../src/launch/autostart.js'
import { fixSkipNotes } from '../../helpers/fix-note-texts.js'
import { prSnapshot } from '../../helpers/row-feed.js'

const NOW = new Date('2026-12-25T12:00:00.000Z')
const REPO = 'example-owner/app'
const lowRisk: RepoPolicy = { ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: true }
const tiered: RepoPolicy = { ...lowRisk, checks: { ready: ['typecheck', 'lint'], batch: ['integration'] } }

const ok = (name: string) => ({ name, conclusion: 'SUCCESS', state: null })
const bad = (name: string) => ({ name, conclusion: 'FAILURE', state: null })
const cancelled = (name: string) => ({ name, conclusion: 'CANCELLED', state: null })
const running = (name: string) => ({ name, conclusion: null, state: null })
const failing = (name: string, signature = 'FAILURE') => ({ name, signature })

/** A head whose ready contexts pass while the batch context `integration` fails: the rollup reads `failure`. */
const batchRed = (over: Partial<PrSnapshot> = {}): PrSnapshot =>
  prSnapshot(REPO, 7, { checks: 'failure', headSha: 'sha-7', checkContexts: [ok('typecheck'), ok('lint'), bad('integration')], failingChecks: [failing('integration')], ...over })

describe('withReadyChecks reads the failing list through the tiers (docketship#4563)', () => {
  it('leaves a batch context out of the failing list and reads success', () => {
    const read = withReadyChecks(batchRed(), tiered.checks)
    expect(read.checks).toBe('success')
    expect(read.failingChecks).toEqual([])
  })

  it('lists only the failing ready contexts', () => {
    const pr = batchRed({ checkContexts: [bad('typecheck'), ok('lint'), bad('integration')], failingChecks: [failing('integration'), failing('typecheck')] })
    const read = withReadyChecks(pr, tiered.checks)
    expect(read.checks).toBe('failure')
    expect(read.failingChecks).toEqual([failing('typecheck')])
  })

  it('returns the same snapshot for a repo with no ready tier', () => {
    const pr = batchRed()
    expect(withReadyChecks(pr, undefined)).toBe(pr)
    expect(withReadyChecks(pr, { batch: ['integration'] })).toBe(pr)
  })
})

describe('the wake fingerprint reads a PR through the tiers (docketship#4563)', () => {
  it('reads a failing batch context as the same progress as a green head', () => {
    const green = prSnapshot(REPO, 7, { checks: 'success', headSha: 'sha-7', checkContexts: [ok('typecheck'), ok('lint')] })
    expect(progressFingerprint(batchRed(), undefined, tiered.checks)).toBe(progressFingerprint(green, undefined, tiered.checks))
  })

  it('reads the whole rollup for a repo with no checks key, as before', () => {
    const green = prSnapshot(REPO, 7, { checks: 'success', headSha: 'sha-7' })
    expect(progressFingerprint(batchRed(), undefined, undefined)).not.toBe(progressFingerprint(green, undefined, undefined))
    expect(progressFingerprint(batchRed(), undefined)).toBe(progressFingerprint(batchRed(), undefined, undefined))
  })
})

describe('an attempt group reads an attempt PR through the tiers (docketship#4563)', () => {
  const record: GroupRecord = {
    startedAt: '2026-12-25T08:00:00.000Z',
    attempts: [{ index: 1, threadId: 't1', branch: 'a', model: 'm', launchFailed: false, settledAt: '2026-12-25T09:00:00.000Z' }],
    decision: null,
  }
  const unread = { kind: 'unknown' } as unknown as Work
  const groupOf = (pr: PrSnapshot, tiers: RepoPolicy['checks']) => deriveGroup(record, new Map([['t1', unread]]), new Map([['t1', attemptPrOf(pr, tiers)]]), NOW.toISOString()).kind
  const readyRunning = batchRed({ checks: 'failure', checkContexts: [ok('typecheck'), running('lint'), bad('integration')] })

  it('keeps the group running while a ready context runs although the rollup already reads failure', () => {
    expect(attemptPrOf(readyRunning, tiered.checks).checks).toBe('pending')
    expect(groupOf(readyRunning, tiered.checks)).toBe('running')
  })

  it('reads the rollup verdict for a repo with no checks key', () => {
    expect(attemptPrOf(readyRunning, undefined)).toEqual({ ref: `${REPO}#7`, state: 'open', checks: 'failure' })
    expect(groupOf(readyRunning, undefined)).toBe('comparing')
  })
})

describe('the reviewer nudge reads the failing checks through the tiers (docketship#4563)', () => {
  const policy: RepoPolicy = { ...tiered, checks: { ready: ['moscow-review', 'lint'], batch: ['integration'] } }
  const red: Row['state']['facts'] = { kind: 'red', why: ['checks'] }
  const waiting = (): PrSnapshot =>
    batchRed({ requestedReviewers: ['example-reviewer'], reviewRequestedAt: '2026-12-20T00:00:00.000Z', checkContexts: [bad('moscow-review'), ok('lint'), bad('integration')], failingChecks: [failing('moscow-review'), failing('integration')] })

  it('is due for a head whose only failing ready check is a process check, although a batch context fails too', () => {
    expect(reviewerNudgeOf({ pr: waiting(), facts: red, policy, ownerLogin: 'example-owner', now: NOW })).toMatchObject({ due: true, reviewers: ['example-reviewer'] })
  })

  it('is not due for a repo with no checks key, where the failing batch context is a check a Fix could repair', () => {
    expect(reviewerNudgeOf({ pr: waiting(), facts: red, policy: { ...policy, checks: undefined }, ownerLogin: 'example-owner', now: NOW })).toMatchObject({ due: false })
  })
})

describe('the merge hold card reads the head through the tiers (docketship#4563)', () => {
  it('reads CI green for a head whose ready contexts pass although its batch context fails', () => {
    expect(prDecisionInput(batchRed(), [], tiered.checks).checks).toBe('success')
    expect(prDecisionInput(batchRed(), []).checks).toBe('failure')
  })
})

describe('the Fix scan reads a red head through the tiers (docketship#4563)', () => {
  const PR_KEY = `pr:${REPO}#7`
  const redRow = (): Row =>
    ({ key: PR_KEY, kind: 'pr', repo: REPO, title: PR_KEY, url: 'https://github.com/x', state: { kind: 'idle', t3: 'ok', facts: { kind: 'red', why: ['checks'] } }, presentation: { section: 'needs-you', need: 'fix', label: 'Red: checks failing', actions: [] }, annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }, hidden: false }) as unknown as Row
  const input = (pr: PrSnapshot, checks: RepoPolicy['checks']): FixInput => ({
    rows: [redRow()], issues: [], prs: [pr], policyOf: () => ({ autostart: { max: 2 }, checks }) as never, maxThreads: Number.POSITIVE_INFINITY, queued: () => false, automation: [], launches: [], now: NOW,
  })
  const retries = (i: FixInput) => pickFixRetries(i, () => null).map((p) => ({ key: p.key, retry: p.retry }))
  const cancelledReady = batchRed({ checkContexts: [cancelled('typecheck'), ok('lint'), bad('integration')], failingChecks: [failing('typecheck', 'CANCELLED'), failing('integration')] })

  it('reruns a head whose only failing ready run was cancelled although a batch context fails too', () => {
    const i = input(cancelledReady, tiered.checks)
    expect(fixDecisionsOf(i).picks).toEqual([])
    expect(fixSkipNotes(i).get(PR_KEY)).toBe('cancelled run awaits a rerun: typecheck')
    expect(retries(i)).toEqual([{ key: PR_KEY, retry: { kind: 'rerun' } }])
  })

  it('picks a Fix for a repo with no checks key, where the failing batch context is a failure run beside the cancelled one', () => {
    const i = input(cancelledReady, undefined)
    expect(fixDecisionsOf(i).picks.map((p) => p.key)).toEqual([PR_KEY])
    expect(retries(i)).toEqual([])
  })
})

describe('the AI review and AI fix picks read the head through the tiers (docketship#4563)', () => {
  const PR_KEY = `pr:${REPO}#7`
  const reviewRow = (): Row =>
    ({ key: PR_KEY, kind: 'pr', repo: REPO, title: PR_KEY, url: 'https://github.com/x', state: { kind: 'idle', t3: 'ok', facts: { kind: 'needs-review' } }, presentation: { section: 'needs-you', need: 'review', label: 'x', actions: [] }, annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }, hidden: false }) as unknown as Row
  const aiPolicy = (checks: RepoPolicy['checks']): RepoPolicy => ({ ...lowRisk, autostart: { max: 2, labels: [] }, afterPr: 'ai-review', checks })
  const pickInput = (checks: RepoPolicy['checks']) => ({ rows: [reviewRow()], prs: [batchRed()], automation: [] as AutomationRecord[], policyOf: () => aiPolicy(checks), maxThreads: 10, queued: () => false })

  it('picks a review for a head whose ready contexts pass although a batch context fails, and none for a repo with no checks key', () => {
    expect(pickAiReviews(pickInput(tiered.checks)).map((p) => p.key)).toEqual([PR_KEY])
    expect(pickAiReviews(pickInput(undefined))).toEqual([])
  })

  it('picks no fix for a repo with no checks key whose rollup fails', () => {
    expect(pickAiFixes(pickInput(undefined))).toEqual([])
  })
})

describe('the held-worktree read lists the PRs the Fix scan may launch on, through the tiers (docketship#4563)', () => {
  const policyOf = (checks: RepoPolicy['checks']) => () => ({ checks })

  it('leaves out a head whose ready contexts pass although a batch context fails', () => {
    expect(redOrConflictingPrs([batchRed()], policyOf(tiered.checks))).toEqual([])
  })

  it('lists a head whose ready context fails and a head that conflicts', () => {
    const readyRed = batchRed({ checkContexts: [bad('typecheck'), ok('lint'), bad('integration')] })
    const conflicting = prSnapshot(REPO, 8, { checks: 'success', mergeable: 'CONFLICTING' })
    expect(redOrConflictingPrs([readyRed, conflicting], policyOf(tiered.checks)).map((pr) => pr.number)).toEqual([7, 8])
  })

  it('lists the rollup-red head of a repo with no checks key, as before', () => {
    expect(redOrConflictingPrs([batchRed()], policyOf(undefined)).map((pr) => pr.number)).toEqual([7])
  })
})
