// A PR row busy on a thread whose run ended `interrupted`, whose facts read red, is a Fix pick like an idle red row (docketship#4326).
// Before this, the story retry skipped the story (it has an open closing PR) and the Fix scan skipped the PR row (it is busy), so owner/app#2863 sat on "Run interrupted".
import { describe, expect, it } from 'vitest'
import type { AutomationRecord, Row, SubjectKey } from '../../../src/core/model.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import { present, staleInterruptedRun } from '../../../src/core/present.js'
import { fixDecisionsOf, type FixInput } from '../../../src/launch/autostart.js'
import { prSnapshot } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const KEY: SubjectKey = `pr:${REPO}#7`
const SHA = 'sha-7'
const THREAD = 'dk.thread-1'
const NOW = new Date('2026-11-27T12:00:00.000Z')
const SENT = '2026-11-27T09:00:00.000Z'

const row = (state: unknown): Row =>
  ({ key: KEY, kind: 'pr', repo: REPO, title: KEY, url: 'https://github.com/x', state, presentation: { section: 'needs-you', label: 'x', actions: [] }, annotations: {}, hidden: false }) as unknown as Row
const ended = (ending: unknown, facts: unknown = { kind: 'red', why: ['checks'] }) => ({
  kind: 'busy',
  facts,
  work: { kind: 'ended', draining: false, thread: { threadId: THREAD, createdAt: '2026-11-27T01:00:00.000Z' }, ending },
})
const interrupted = { kind: 'errored', status: 'interrupted', error: 'process exited' }
const record = (rule: string, over: Partial<AutomationRecord> = {}): AutomationRecord => ({ rule, threadId: KEY, key: SHA, value: null, at: SENT, ...over }) as AutomationRecord
const input = (state: unknown, over: Partial<FixInput> = {}): FixInput => ({
  rows: [row(state)],
  issues: [],
  prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: SHA })],
  policyOf: () => ({ autostart: { max: 2 } }) as never,
  maxThreads: Number.POSITIVE_INFINITY,
  queued: () => false,
  automation: [],
  launches: [],
  now: NOW,
  ...over,
})
const picks = (i: FixInput) => fixDecisionsOf(i).picks.filter((p) => p.key === KEY)

describe('a PR row whose thread run ended interrupted and whose facts read red', () => {
  it('is a Fix pick for a failing check when no Fix ran on the head sha', () => {
    expect(picks(input(ended(interrupted)))).toEqual([expect.objectContaining({ key: KEY, headSha: SHA, unsettled: true, relaunch: false, conflictOnly: false })])
  })

  it('is a conflict-only Fix pick for a conflict', () => {
    const i = input(ended(interrupted, { kind: 'red', why: ['conflict'], base: 'develop' }), { prs: [prSnapshot(REPO, 7, { checks: 'success', mergeable: 'CONFLICTING', headSha: SHA })] })
    expect(picks(i)).toEqual([expect.objectContaining({ headSha: SHA, conflictOnly: true })])
  })

  it('is one relaunch pick when the Fix on this head was sent over 30 minutes ago', () => {
    expect(picks(input(ended(interrupted), { automation: [record('fix')] }))).toEqual([expect.objectContaining({ headSha: SHA, relaunch: true })])
  })

  it('is no pick once the head had its relaunch', () => {
    expect(picks(input(ended(interrupted), { automation: [record('fix'), record('fix-relaunch')] }))).toEqual([])
  })

  it('is no pick while the Fix on this head is under 30 minutes old', () => {
    expect(picks(input(ended(interrupted), { automation: [record('fix', { at: '2026-11-27T11:50:00.000Z' })] }))).toEqual([])
  })

  it('is no pick after a Stop request on the thread', () => {
    const stop = { rule: 'stop-request', threadId: THREAD, key: 'run-1', value: null, at: SENT } as AutomationRecord
    expect(picks(input(ended(interrupted), { automation: [stop] }))).toEqual([])
  })

  it('is no pick for a quota ending, which the quota rule relaunches', () => {
    expect(picks(input(ended({ ...interrupted, reason: 'quota' })))).toEqual([])
  })

  it('is no pick for a failed run', () => {
    expect(picks(input(ended({ kind: 'errored', status: 'failed', error: 'boom' })))).toEqual([])
  })

  it('is no pick while the facts read needs-review', () => {
    expect(picks(input(ended(interrupted, { kind: 'needs-review', holds: ['needs-review label'] }), { prs: [prSnapshot(REPO, 7, { headSha: SHA })] }))).toEqual([])
  })

  it('presents outside needs-you, says a Fix runs, and offers no Settle or Merge', () => {
    const state = ended(interrupted) as never
    expect(staleInterruptedRun(state)).toBe(true)
    const p = present(state, { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false } as never, DEFAULT_REPO_POLICY, { kind: 'pr', closesIssue: true } as never)
    expect(p.section).toBe('waiting')
    expect(p.label).toBe('Red since the run was interrupted: checks failing; Fix runs')
    expect(p.actions.map((a) => a.op)).not.toContain('settle')
    expect(p.actions.map((a) => a.op)).not.toContain('merge')
  })
})
