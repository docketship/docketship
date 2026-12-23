// docketship#317: the nightly review's repairs. Every kind runs on every review; one run settles at most 25 threads and retries at most 10 starts. Pure: no clock, no I/O.
import { describe, expect, it } from 'vitest'
import { DEFAULT_STATUS_REVIEW, readStatusReviewSetting } from '../../src/core/status-review.ts'
import { planRepairs, REPAIRS_PER_RUN, RETRIES_PER_RUN, repairKindOf, type RepairableStall } from '../../src/core/status-review-repairs.ts'

const outlived = (n: number): RepairableStall => ({ kind: 'thread-outlives-subject', subject: `story:acme/app#${n}`, threadId: `t-${n}`, repair: 'settle' })
const replaced = (n: number): RepairableStall => ({ kind: 'thread-superseded', subject: `story:acme/app#${n}`, threadId: `t-${n}`, repair: 'settle' })
const stale = (n: number): RepairableStall => ({ kind: 'stale-review', subject: `pr:acme/app#${n}`, repair: 'review' })
const failed = (n: number): RepairableStall => ({ kind: 'start-failed', subject: `story:acme/app#${n}`, repair: 'retry' })

describe('the stored setting', () => {
  it('ignores the repair switches an earlier build stored', () => {
    expect(readStatusReviewSetting('{"enabled":true,"time":"07:45","repairs":{"settleFinished":false}}')).toEqual({ enabled: true, time: '07:45' })
    expect(readStatusReviewSetting(undefined)).toEqual(DEFAULT_STATUS_REVIEW)
  })
})

describe('planRepairs', () => {
  it('maps a thread that outlived its subject, a thread a newer one replaced and a stale review to their kinds, and every other stall to none', () => {
    expect(repairKindOf(outlived(1))).toBe('settleFinished')
    expect(repairKindOf(replaced(1))).toBe('settleReplaced')
    expect(repairKindOf(stale(1))).toBe('restartReview')
    expect(repairKindOf(failed(1))).toBe('retryStart')
    expect(repairKindOf({ kind: 'thread-ended-silent', subject: 'story:acme/app#1', threadId: 't', repair: 'restart' })).toBeNull()
    expect(repairKindOf({ kind: 'owner-step-waiting', subject: 'story:acme/app#1' })).toBeNull()
    expect(repairKindOf({ kind: 'after-merge-step', subject: 'story:acme/app#1', threadId: 't' })).toBeNull()
  })

  it('plans every repairable stall, and leaves a finding for the owner or a story out', () => {
    const plan = planRepairs([outlived(1), replaced(2), stale(3), failed(4), { kind: 'needs-approval', subject: 'story:acme/app#5' }, { kind: 'ready-no-thread', subject: 'story:acme/app#6' }])
    expect(plan.run.map((p) => p.repair)).toEqual(['settleFinished', 'settleReplaced', 'restartReview', 'retryStart'])
    expect(plan.left).toEqual([])
  })

  it('retries at most 10 failed starts, apart from the settle count', () => {
    const plan = planRepairs([...Array.from({ length: 12 }, (_, i) => failed(i + 1)), outlived(50)])
    expect(plan.run.filter((p) => p.repair === 'retryStart')).toHaveLength(RETRIES_PER_RUN)
    expect(plan.run.some((p) => p.repair === 'settleFinished')).toBe(true)
    expect(plan.left.map((p) => p.stall.subject)).toEqual(['story:acme/app#11', 'story:acme/app#12'])
  })

  it('settles at most 25 threads, and lists the rest as left for the next run; a review start is not a settle', () => {
    expect(REPAIRS_PER_RUN).toBe(25)
    const stalls = [...Array.from({ length: 20 }, (_, i) => outlived(100 + i)), ...Array.from({ length: 10 }, (_, i) => replaced(200 + i)), stale(300), stale(301)]
    const plan = planRepairs(stalls)
    const settles = plan.run.filter((p) => p.repair !== 'restartReview')
    expect(settles).toHaveLength(25)
    expect(settles.slice(0, 20).every((p) => p.repair === 'settleFinished')).toBe(true)
    expect(plan.run.filter((p) => p.repair === 'restartReview').map((p) => p.stall.subject)).toEqual(['pr:acme/app#300', 'pr:acme/app#301'])
    expect(plan.left.map((p) => p.stall.subject)).toEqual(Array.from({ length: 5 }, (_, i) => `story:acme/app#${205 + i}`))
  })
})
