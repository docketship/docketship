import type { IssueFacts, MessageFacts, PrSnapshot, RunFacts, RunStatus, ThreadFacts } from '../../src/core/model.js'
import { threadIdFor } from '../../src/core/work.js'

// Fact builders for the hub automation tests: one story, its thread and its PR over a fixed clock.
export const REPO = 'acme/app'
export const MIN = 60_000
export const T0 = Date.parse('2026-10-09T12:00:00.000Z')
export const STORY = `story:${REPO}#5`
export const THREAD = threadIdFor(STORY, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
export const PR_URL = `https://github.com/${REPO}/pull/7`

let seq = 0
export const iso = (offsetMs: number): string => new Date(T0 + offsetMs).toISOString()

export function issue(over: Partial<IssueFacts> = {}): IssueFacts {
  return {
    key: STORY, repo: REPO, number: 5, kind: 'story', title: 'Story 5', url: `https://github.com/${REPO}/issues/5`, state: 'open', stateReason: null,
    createdAt: iso(-10 * 24 * 60 * MIN), updatedAt: iso(-60 * MIN), closedAt: null, labels: [], marker: null, blockedBy: [], markerRefs: [],
    hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [], children: [], epic: null, dataFindings: [], closingPrs: [], ...over,
  }
}

export const closedIssue = (): IssueFacts => issue({ state: 'closed', stateReason: 'completed', closedAt: iso(-10 * MIN) })

export function message(id: string, text: string, over: Partial<MessageFacts> = {}): MessageFacts {
  seq += 1
  return { id, role: 'assistant', createdAt: iso(-5 * MIN + seq), text, streaming: false, createdBy: null, ...over }
}

export function thread(over: Partial<ThreadFacts> = {}): ThreadFacts {
  return {
    threadId: THREAD, createdAt: iso(-60 * MIN), updatedAt: iso(-MIN), settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: iso(0), branch: null, relationshipToParent: null,
    parentThreadId: null, pullRequests: [], runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-60 * MIN), runId: null }], messages: [], openUserInput: null, subagents: [], ...over,
  }
}

export const run = (status: RunStatus, ordinal = 1): RunFacts => ({ status, ordinal, requestedAt: iso(-60 * MIN), runId: null })

export function pr(over: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    key: `pr:${REPO}#7`, repo: REPO, number: 7, title: 'feat: five', url: PR_URL, isDraft: false, checks: 'pending', mergeable: 'MERGEABLE', reviewDecision: null, headRef: 'story/5',
    baseRef: 'develop', headSha: 'a'.repeat(40), labels: [], createdAt: iso(-3 * 60 * MIN), body: '', files: [], filesTruncated: false, closes: [], reviewedSha: null, ...over,
  }
}

