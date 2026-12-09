// docketship#2273: which verbs a derived row admits. Each case was a bridge integration test; `admit` is the pure
// function the hub's launch and GitHub verbs call, so the cases run on it directly over rows the core derives from a feed.
import { describe, expect, it } from 'vitest'
import { admit } from '../../../src/core/admit.js'
import type { ActionOp } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/launch/ids.js'
import { envSnapshot, issueFacts, prSnapshot, rowFeed, threadFacts, type RowFeed, type RowFeedInput } from '../../helpers/row-feed.js'

const REPO = 'o/r'
const KEY = `story:${REPO}#12`
const UUID = '11111111-1111-4111-8111-111111111111'

const feedOf = (over: Parameters<typeof issueFacts>[2] = {}, input: Omit<RowFeedInput, 'issues'> = {}): RowFeed =>
  rowFeed({ issues: [issueFacts(REPO, 12, { title: 'Login retry', ...over })], ...input })

const verdict = (feed: RowFeed, key: string, op: ActionOp) => {
  const row = feed.automation.row(key)
  expect(row, key).toBeDefined()
  return admit(row!, { subject: key, op })
}

describe('admit on a story row', () => {
  it('lists Start on a ready story and refuses it once the row works', () => {
    const feed = feedOf()
    expect(verdict(feed, KEY, 'start')).toEqual({ ok: true })
    feed.ledger.insertLaunch({ threadId: 'thread-1', subjectKey: KEY, kind: 'start', commandId: 'c', branch: null, args: {}, at: '2026-10-09T12:00:00.000Z' })
    return feed.automation.rederive().then(() => {
      expect(feed.automation.row(KEY)?.state.kind).toBe('busy')
      expect(verdict(feed, KEY, 'start')).toEqual({ ok: false, reason: 'start is not available on this row' })
    })
  })

  it('refuses Start on a deferred story', () => {
    const marker = { status: 'deferred' as const, rawStatus: 'deferred', reason: null, until: '2026-12-01', confirmedAt: null, refs: [] }
    expect(verdict(feedOf({ marker }), KEY, 'start')).toMatchObject({ ok: false })
  })

  it('refuses Start on a story with an open question, and lists Answer', () => {
    const feed = feedOf({ questions: ['is X done?'] })
    expect(verdict(feed, KEY, 'start')).toMatchObject({ ok: false })
    expect(verdict(feed, KEY, 'answer')).toEqual({ ok: true })
  })

  it('refuses Start on a story with an unfinished blocker with the reason, and labels the row with the blocker', () => {
    const feed = feedOf({ blockedBy: [{ ref: `${REPO}#3`, state: 'open' }] })
    expect(verdict(feed, KEY, 'start')).toEqual({ ok: false, reason: 'start is not available on this row' })
    expect(feed.automation.row(KEY)?.presentation.label).toContain('#3')
  })

  it('refuses Answer, Review, Unblock and Approve on a ready story, naming the verb', () => {
    const feed = feedOf()
    for (const op of ['answer', 'review', 'unblock', 'approve'] as const) expect(verdict(feed, KEY, op), op).toEqual({ ok: false, reason: `${op} is not available on this row` })
  })

  it('lists Review on a needs-review story and Unblock on an on-hold story', () => {
    expect(verdict(feedOf({ labels: ['needs-review'] }), KEY, 'review')).toEqual({ ok: true })
    expect(verdict(feedOf({ labels: ['on-hold'] }), KEY, 'unblock')).toEqual({ ok: true })
  })

  it('lists Approve on a story a proposing policy leaves unapproved', () => {
    const feed = feedOf({}, { policy: { [REPO]: { storyDefault: 'proposed' } }, projects: [{ dir: '/p', repo: REPO }] })
    expect(verdict(feed, KEY, 'approve')).toEqual({ ok: true })
  })

  it('lists Settle on a story whose thread ended on a failed run', () => {
    const threadId = threadIdFor(KEY, UUID)
    const feed = feedOf({}, { threads: [threadFacts(threadId, { runs: [{ status: 'failed', ordinal: 1, requestedAt: '2026-10-09T11:55:00.000Z', runId: null }] })] })
    expect(verdict(feed, KEY, 'settle')).toEqual({ ok: true })
  })
})

describe('admit on a projected row', () => {
  it('refuses Close on a PR row', () => {
    const feed = rowFeed({ prs: [prSnapshot('acme/widgets', 7)] })
    expect(verdict(feed, 'pr:acme/widgets#7', 'close')).toEqual({ ok: false, reason: 'close is not available on this row' })
  })

  it('refuses Unblock on a red env row', () => {
    const feed = rowFeed({ envs: [envSnapshot('acme/widgets', 'develop')] })
    expect(verdict(feed, 'env:acme/widgets@develop', 'unblock')).toEqual({ ok: false, reason: 'unblock is not available on this row' })
  })
})
