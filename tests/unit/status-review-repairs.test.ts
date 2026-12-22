// docketship#317: the nightly review's repair kinds. Each kind has its own switch, off by default; one run settles at most 25 threads. Pure: no clock, no I/O.
import { describe, expect, it } from 'vitest'
import { DEFAULT_STATUS_REVIEW, readStatusReviewSetting } from '../../src/core/status-review.ts'
import { planRepairs, REPAIRS_PER_RUN, repairKindOf, type RepairableStall } from '../../src/core/status-review-repairs.ts'

const outlived = (n: number): RepairableStall => ({ kind: 'thread-outlives-subject', subject: `story:acme/app#${n}`, threadId: `t-${n}`, repair: 'settle' })
const replaced = (n: number): RepairableStall => ({ kind: 'thread-superseded', subject: `story:acme/app#${n}`, threadId: `t-${n}`, repair: 'settle' })
const stale = (n: number): RepairableStall => ({ kind: 'stale-review', subject: `pr:acme/app#${n}`, repair: 'review' })
const ALL = { settleFinished: true, settleReplaced: true, restartReview: true }

describe('the repair switches of the status review setting', () => {
  it('reads every kind off when nothing is stored, when the stored setting has no repairs, and when a value is not a boolean', () => {
    const off = { settleFinished: false, settleReplaced: false, restartReview: false }
    expect(DEFAULT_STATUS_REVIEW.repairs).toEqual(off)
    expect(readStatusReviewSetting(undefined).repairs).toEqual(off)
    expect(readStatusReviewSetting('{"enabled":true,"time":"07:45"}')).toEqual({ enabled: true, time: '07:45', repairs: off })
    expect(readStatusReviewSetting('{"enabled":true,"time":"07:45","repairs":{"settleFinished":"yes","restartReview":1}}').repairs).toEqual(off)
    expect(readStatusReviewSetting('{"enabled":true,"time":"07:45","repairs":"all"}').repairs).toEqual(off)
  })

  it('reads each kind on its own switch', () => {
    const read = (key: string) => readStatusReviewSetting(`{"enabled":true,"time":"09:00","repairs":{"${key}":true}}`).repairs
    expect(read('settleFinished')).toEqual({ settleFinished: true, settleReplaced: false, restartReview: false })
    expect(read('settleReplaced')).toEqual({ settleFinished: false, settleReplaced: true, restartReview: false })
    expect(read('restartReview')).toEqual({ settleFinished: false, settleReplaced: false, restartReview: true })
  })
})

describe('planRepairs', () => {
  it('maps a thread that outlived its subject, a thread a newer one replaced and a stale review to their kinds, and every other stall to none', () => {
    expect(repairKindOf(outlived(1))).toBe('settleFinished')
    expect(repairKindOf(replaced(1))).toBe('settleReplaced')
    expect(repairKindOf(stale(1))).toBe('restartReview')
    expect(repairKindOf({ kind: 'thread-ended-silent', subject: 'story:acme/app#1', threadId: 't', repair: 'restart' })).toBeNull()
    expect(repairKindOf({ kind: 'owner-step-waiting', subject: 'story:acme/app#1' })).toBeNull()
    expect(repairKindOf({ kind: 'after-merge-step', subject: 'story:acme/app#1', threadId: 't' })).toBeNull()
  })

  it('plans nothing while every kind is off', () => {
    expect(planRepairs([outlived(1), replaced(2), stale(3)], { settleFinished: false, settleReplaced: false, restartReview: false })).toEqual({ run: [], left: [] })
  })

  it('plans only the kinds that are on', () => {
    const plan = planRepairs([outlived(1), replaced(2), stale(3)], { settleFinished: false, settleReplaced: true, restartReview: false })
    expect(plan.run.map((p) => [p.repair, p.stall.subject])).toEqual([['settleReplaced', 'story:acme/app#2']])
    expect(plan.left).toEqual([])
  })

  it('settles at most 25 threads, and lists the rest as left for the next run; a review start is not a settle', () => {
    expect(REPAIRS_PER_RUN).toBe(25)
    const stalls = [...Array.from({ length: 20 }, (_, i) => outlived(100 + i)), ...Array.from({ length: 10 }, (_, i) => replaced(200 + i)), stale(300), stale(301)]
    const plan = planRepairs(stalls, ALL)
    const settles = plan.run.filter((p) => p.repair !== 'restartReview')
    expect(settles).toHaveLength(25)
    expect(settles.slice(0, 20).every((p) => p.repair === 'settleFinished')).toBe(true)
    expect(plan.run.filter((p) => p.repair === 'restartReview').map((p) => p.stall.subject)).toEqual(['pr:acme/app#300', 'pr:acme/app#301'])
    expect(plan.left.map((p) => p.stall.subject)).toEqual(Array.from({ length: 5 }, (_, i) => `story:acme/app#${205 + i}`))
  })
})
