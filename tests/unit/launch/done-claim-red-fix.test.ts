// A PR row busy on a thread that ended saying its work is done, whose facts then went red (a failing check, or a conflict after the base moved), is a Fix pick like an idle red row.
// Before this, only a merge-hold ask that went red (#3204) reached the Fix scan, so docketship#2439 sat red with a "Says done" card while the owner's replies went to a review thread that cannot push.
import { describe, expect, it } from 'vitest'
import type { Row, SubjectKey } from '../../../src/core/model.js'
import { present } from '../../../src/core/present.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import { fixDecisionsOf, type FixInput } from '../../../src/launch/autostart.js'
import { prSnapshot } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const KEY: SubjectKey = `pr:${REPO}#7`
const SHA = 'sha-7'
const NOW = new Date('2026-11-15T12:00:00.000Z')

const row = (state: unknown): Row =>
  ({ key: KEY, kind: 'pr', repo: REPO, title: KEY, url: 'https://github.com/x', state, presentation: { section: 'needs-you', label: 'x', actions: [] }, annotations: {}, hidden: false }) as unknown as Row
const done = (facts: unknown, ending: unknown = { kind: 'claims-done' }) => ({
  kind: 'busy',
  facts,
  work: { kind: 'ended', draining: false, thread: { threadId: 't', createdAt: '2026-11-14T01:00:00.000Z' }, ending },
})
const conflict = { kind: 'red', why: ['conflict'], base: 'develop' }
const input = (state: unknown, over: Partial<FixInput> = {}): FixInput => ({
  rows: [row(state)],
  issues: [],
  prs: [prSnapshot(REPO, 7, { checks: 'success', mergeable: 'CONFLICTING', headSha: SHA })],
  policyOf: () => ({ autostart: { max: 2 } }) as never,
  maxThreads: Number.POSITIVE_INFINITY,
  queued: () => false,
  automation: [],
  launches: [],
  now: NOW,
  ...over,
})

describe('a PR whose thread said done and whose facts then went red', () => {
  it('is a conflict-only Fix pick for a conflict', () => {
    expect(fixDecisionsOf(input(done(conflict))).picks).toEqual([expect.objectContaining({ key: KEY, headSha: SHA, conflictOnly: true, unsettled: true })])
  })

  it('is a Fix pick for a failing check', () => {
    const i = input(done({ kind: 'red', why: ['checks'] }), { prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: SHA })] })
    expect(fixDecisionsOf(i).picks).toEqual([expect.objectContaining({ key: KEY, conflictOnly: false })])
  })

  it('is no pick while the facts read needs-review', () => {
    expect(fixDecisionsOf(input(done({ kind: 'needs-review', holds: ['needs-review label'] }), { prs: [prSnapshot(REPO, 7, { headSha: SHA })] })).picks).toEqual([])
  })

  it('is no pick when the thread ended asking a question', () => {
    expect(fixDecisionsOf(input(done(conflict, { kind: 'question', text: 'Which base?', parked: false }))).picks).toEqual([])
  })

  it('presents outside needs-you, says a Fix runs, and offers no Settle or Merge', () => {
    const p = present(done(conflict) as never, { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false } as never, DEFAULT_REPO_POLICY, { kind: 'pr', closesIssue: true } as never)
    expect(p.section).toBe('waiting')
    expect(p.label).toBe('Red since the thread said done: merge conflict; Fix runs')
    expect(p.actions.map((a) => a.op)).not.toContain('settle')
    expect(p.actions.map((a) => a.op)).not.toContain('merge')
  })
})
