// docketship#4616: the row of an open story whose last build thread ended as finished, derived from a story body.
import { deriveRows } from '../../src/core/derive.js'
import { DEFAULT_REPO_POLICY, type IssueFacts, type LaunchRecord, type RepoPolicy, type Row, type Sources, type ThreadFacts } from '../../src/core/model.js'
import { storyAskFacts } from '../../src/core/story-ask.js'
import { threadIdFor } from '../../src/core/work.js'

const NOW = new Date('2026-11-28T01:00:00.000Z')
const KEY = 'story:acme/app#7'
const iso = (minutes: number): string => new Date(NOW.getTime() - minutes * 60_000).toISOString()
const BANNER = '____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________'

/** `openOwnerItems` is what the hub counted from the body; `closeHold` reads it. */
export function doneClaimedRow(body: string, openOwnerItems: number, policy: Partial<RepoPolicy> = {}): Row {
  const ask = storyAskFacts(body)
  const issue: IssueFacts = {
    key: KEY, repo: 'acme/app', number: 7, kind: 'story', title: 'STORY: the supplier downloads the test file', url: 'https://github.com/acme/app/issues/7', state: 'open', stateReason: null,
    createdAt: iso(60 * 24 * 8), updatedAt: iso(60), closedAt: null, labels: [], marker: { status: 'active', rawStatus: 'active', reason: null, until: null, confirmedAt: null }, blockedBy: [], markerRefs: [],
    hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [], openOwnerItems, ...(ask === null ? {} : { askFacts: ask }), children: [], epic: null, dataFindings: [], closingPrs: [],
  }
  const thread: ThreadFacts = {
    threadId: threadIdFor(KEY, 'u1'), createdAt: iso(30), updatedAt: iso(1), settledAt: iso(5), archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null, relationshipToParent: null, parentThreadId: null,
    pullRequests: [], runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(30), runId: null }], messages: [{ id: 'm1', role: 'assistant', createdAt: iso(6), text: `PR open; the handoff is on the issue.\n${BANNER}`, streaming: false, createdBy: null }], openUserInput: null, subagents: [],
  }
  const launch: LaunchRecord = {
    threadId: thread.threadId, subjectKey: KEY, kind: 'start', commandId: 'c1', attempts: 1, branch: null, createdAt: iso(31), attemptedAt: iso(31), sentAt: null, step: 'worktree', errorCode: null, errorText: null, dismissedAt: null,
  }
  const sources: Sources = {
    github: { issues: [issue], prs: [], envs: [], problem: null }, t3: { threads: [thread], problem: null }, ledger: { launches: [launch], adopted: {}, snoozes: [], automation: [] }, policy: { repos: { 'acme/app': { ...DEFAULT_REPO_POLICY, ...policy } } },
  }
  const row = deriveRows(sources, NOW).rows.find((r) => r.key === KEY)
  if (row === undefined) throw new Error('no row')
  return row
}

/** Three of five lines are unticked, in each spelling a body uses. */
export const OPEN_LINES_BODY = `The supplier can fetch the test file.

## Done when

- [ ] \`owner:\` the supplier downloads the large object and the times go on the issue
- [x] test: the spike returns 401 on a forged token
- [ ] owner: the last two releases are uploaded through the transfer page
- [ ] cmd: \`pnpm lint\` exits 0
- [x] \`owner:\` the decision record is accepted

## Won't

- [ ] cmd: this line is outside Done when
`
