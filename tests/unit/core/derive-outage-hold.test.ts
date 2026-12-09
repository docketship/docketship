// docketship#4067: a PR row whose Fix run failed in an API outage waits (section waiting) until its one retry is spent; a second failure shows the card.
import { describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.js'
import { OUTAGE_RETRY_RULE } from '../../../src/core/outage-retry.js'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type LaunchRecord, type PrSnapshot, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'

const NOW = new Date('2026-11-21T12:00:00.000Z')
const MIN = 60_000
const iso = (offsetMs: number): string => new Date(NOW.getTime() + offsetMs).toISOString()
const REPO = 'acme/app'
const KEY = `pr:${REPO}#2129`
const THREAD = threadIdFor(KEY, 'u1')
const ERROR = 'Claude sent nothing for 10 minutes. The API or a gateway in front of it is not responding.'
const snap = { key: KEY, repo: REPO, number: 2129, title: 'fix: x', url: `https://github.com/${REPO}/pull/2129`, isDraft: false, checks: 'failure', mergeable: 'MERGEABLE', reviewDecision: null, headRef: 'story/1', baseRef: 'develop', headSha: 'd'.repeat(40), labels: [], createdAt: iso(-600 * MIN), body: '', files: [], filesTruncated: false, closes: [], reviewedSha: null } as unknown as PrSnapshot
const thread: ThreadFacts = { threadId: THREAD, createdAt: iso(-120 * MIN), updatedAt: iso(-40 * MIN), settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null, relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [{ status: 'failed', ordinal: 1, requestedAt: iso(-60 * MIN), runId: null, error: ERROR }], messages: [], openUserInput: null, subagents: [] } as unknown as ThreadFacts
const launch: LaunchRecord = { threadId: THREAD, subjectKey: KEY, kind: 'fix', commandId: 'c1', attempts: 1, branch: null, createdAt: iso(-120 * MIN), attemptedAt: iso(-120 * MIN), sentAt: iso(-119 * MIN), step: 'worktree', errorCode: null, errorText: null, dismissedAt: null } as unknown as LaunchRecord
const rowOf = (automation: AutomationRecord[]) => deriveRows({ github: { issues: [], prs: [snap], envs: [], problem: null }, t3: { threads: [thread], problem: null }, ledger: { launches: [launch], adopted: {}, snoozes: [], automation }, policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, risk: 'low' as const } } } }, NOW).rows.find((r) => r.key === KEY)
const retried = { threadId: THREAD, rule: OUTAGE_RETRY_RULE, key: KEY, value: null, at: iso(-10 * MIN), messageId: null, status: 'sent' } as AutomationRecord

describe('a PR row whose Fix run failed in an API outage', () => {
  it('carries when the run was requested on its ending', () => {
    const state = rowOf([])?.state
    expect(state?.kind === 'busy' && state.work.kind === 'ended' && state.work.ending.kind === 'errored' ? state.work.ending.outageAt : null).toBe(iso(-60 * MIN))
  })
  it('waits, with no card, until the one retry is spent', () => {
    const row = rowOf([])
    expect(row?.presentation.section).toBe('waiting')
    expect(row?.presentation.label).toMatch(/retrying once after an API outage/)
    expect(row?.presentation.decision).toBeUndefined()
  })
  it('shows the card once the retry is spent and the run failed again', () => {
    expect(rowOf([retried])?.presentation.section).toBe('needs-you')
  })
})
