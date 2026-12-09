// docketship#5182: the hub writes the `moscow-review` commit status from the result of the review thread it started, never from a comment's wording.
import { describe, expect, it } from 'vitest'
import type { AutomationRecord, LaunchRecord, SubjectKey, ThreadFacts } from '../../../src/core/model.js'
import { MOSCOW_REVIEW_RULE, MOSCOW_STATUS_RULE, pickMoscowStatuses } from '../../../src/launch/moscow-review.js'
import { prSnapshot, threadFacts } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const HEAD = 'a'.repeat(40)
const NEXT = 'b'.repeat(40)
const key: SubjectKey = `pr:${REPO}#7`
const reviewRecord = (sha: string, at = '2026-12-03T10:00:00.000Z'): AutomationRecord => ({ threadId: key, rule: MOSCOW_REVIEW_RULE, key: sha, value: null, at })
const launch = (threadId: string, over: Partial<LaunchRecord> = {}): LaunchRecord => ({
  threadId, subjectKey: key, kind: 'review', commandId: null, attempts: 1, branch: null, createdAt: '2026-12-03T10:00:05.000Z', attemptedAt: '2026-12-03T10:00:05.000Z', sentAt: '2026-12-03T10:00:06.000Z',
  step: 'thread', errorCode: null, errorText: null, dismissedAt: null, autostart: true, ...over,
})
const ending = (threadId: string, text: string, over: Partial<ThreadFacts> = {}): ThreadFacts =>
  threadFacts(threadId, { messages: [{ id: `m-${threadId}`, role: 'assistant', createdAt: '2026-12-03T10:20:00.000Z', text, streaming: false, createdBy: null }], ...over })
const result = (sha: string, must = 0, should = 0): string => `Review posted.\nMOSCOW REVIEW RESULT: ${sha} open-must=${must} open-should=${should}\n`

const pick = (over: Partial<Parameters<typeof pickMoscowStatuses>[0]> = {}) =>
  pickMoscowStatuses({
    prs: [prSnapshot(REPO, 7, { headSha: HEAD })],
    automation: [reviewRecord(HEAD)],
    launches: [launch('t-review')],
    threads: [ending('t-review', result(HEAD))],
    ...over,
  })

describe('pickMoscowStatuses', () => {
  it('writes success on the head a hub-started review thread reports with no open Must or Should', () => {
    expect(pick()).toEqual([{ key, repo: REPO, headSha: HEAD, threadId: 't-review', description: 'review thread t-review: no open Must or Should' }])
  })

  it('reads the result line when the thread wraps it in backticks', () => {
    expect(pick({ threads: [ending('t-review', `Done.\n\`MOSCOW REVIEW RESULT: ${HEAD} open-must=0 open-should=0\`\n\nYOU CAN SETTLE THIS ISSUE NOW.`)] })).toHaveLength(1)
  })

  it('writes nothing for a thread that reports an open Must or an open Should', () => {
    expect(pick({ threads: [ending('t-review', result(HEAD, 1, 0))] })).toEqual([])
    expect(pick({ threads: [ending('t-review', result(HEAD, 0, 2))] })).toEqual([])
  })

  it('writes nothing for a result line posted by a thread the hub did not start for that head', () => {
    // The authoring thread ends with the same line, but no launch record names it.
    expect(pick({ threads: [ending('t-author', result(HEAD))], launches: [launch('t-review')] })).toEqual([])
    // The review thread of another PR cannot speak for this one.
    expect(pick({ launches: [launch('t-review', { subjectKey: `pr:${REPO}#8` })] })).toEqual([])
    // A launch that is not a review (a Fix) cannot report a review result.
    expect(pick({ launches: [launch('t-review', { kind: 'fix' })] })).toEqual([])
    // A review launched before the hub recorded the head's `moscow-review` record belongs to an earlier head.
    expect(pick({ launches: [launch('t-review', { createdAt: '2026-12-03T09:00:00.000Z' })] })).toEqual([])
  })

  it('writes nothing for a head the hub never recorded a review for', () => {
    expect(pick({ automation: [] })).toEqual([])
  })

  it('writes no success on a head pushed after the review', () => {
    expect(pick({ prs: [prSnapshot(REPO, 7, { headSha: NEXT })] })).toEqual([])
  })

  it('writes nothing for a result line that names another head sha', () => {
    expect(pick({ threads: [ending('t-review', result(NEXT))] })).toEqual([])
  })

  it('writes nothing for a thread still streaming or one whose run errored', () => {
    const streaming = ending('t-review', result(HEAD), { messages: [{ id: 'm', role: 'assistant', createdAt: '2026-12-03T10:20:00.000Z', text: result(HEAD), streaming: true, createdBy: null }] })
    expect(pick({ threads: [streaming] })).toEqual([])
    expect(pick({ launches: [launch('t-review', { errorCode: 't3-rejected' })] })).toEqual([])
  })

  it('writes nothing again once the hub recorded the status for that head', () => {
    const written: AutomationRecord = { threadId: key, rule: MOSCOW_STATUS_RULE, key: HEAD, value: 'success', at: '2026-12-03T10:21:00.000Z' }
    expect(pick({ automation: [reviewRecord(HEAD), written] })).toEqual([])
  })

  it('reads the review of the head each record names when a later head has its own review', () => {
    const picks = pick({
      prs: [prSnapshot(REPO, 7, { headSha: NEXT })],
      automation: [reviewRecord(HEAD), reviewRecord(NEXT, '2026-12-03T11:00:00.000Z')],
      launches: [launch('t-first'), launch('t-second', { createdAt: '2026-12-03T11:00:05.000Z' })],
      threads: [ending('t-first', result(HEAD)), ending('t-second', result(NEXT))],
    })
    expect(picks.map((p) => [p.headSha, p.threadId])).toEqual([[NEXT, 't-second']])
  })
})
