// docketship#4631: which stories' newest claimant thread ended blocked. Pure; `src/cli/commands/blocked-claims-audit-cli.ts` reads T3 and GitHub and prints what this returns.
import type { SubjectKey } from './model.js'
import { carriesDoneLine, claimsStoryDone, endedBlockedByText, subjectOf } from './work.js'

/** One `dk.` thread as T3 holds it: its newest finished assistant message and whether it links a pull request. */
export interface AuditThread {
  threadId: string
  createdAt: string
  settledAt: string | null
  branch: string | null
  hasPullRequest: boolean
  /** The newest finished assistant message; empty when the thread has none. */
  text: string
}

/** A story as GitHub holds it: open or closed, and whether a merged PR closes it. */
export interface AuditStoryState {
  state: 'open' | 'closed'
  mergedPr: boolean
}

interface BlockedClaim {
  subject: SubjectKey
  threadId: string
  state: AuditStoryState['state']
  mergedPr: boolean
  /** The thread's last message carries the settle banner or `EXIT: done`, so the hub read it as a done claim before #4631. */
  carriedDoneLine: boolean
}

interface BlockedClaimsAudit {
  claims: BlockedClaim[]
  /** Claims whose thread carried the done line: each lost its `autoClose`. */
  loseAutoClose: number
  /** Closed stories with no merged PR, among the claims. */
  closedWithoutPr: number
}

const STORY_SUBJECT = /^story:.+#(\d+)$/

/** The repo of a `story:owner/repo#N` subject. */
export function repoOfStory(subject: SubjectKey): string {
  return subject.slice('story:'.length, subject.lastIndexOf('#'))
}

/** The newest claimant thread of each story, by `createdAt`. A claimant is a thread on the story's own branch (`claimsStoryDone`); T3 holds no launch record, so a `fix`, `answer` or `cleanup` thread on another branch never counts. */
function newestClaimants(threads: readonly AuditThread[]): Map<SubjectKey, AuditThread> {
  const newest = new Map<SubjectKey, AuditThread>()
  for (const t of threads) {
    const subject = subjectOf(t.threadId)
    const number = subject === null ? null : STORY_SUBJECT.exec(subject)?.[1]
    if (subject === null || number === undefined || number === null || t.settledAt === null) continue
    if (!claimsStoryDone(undefined, { branch: t.branch }, Number(number))) continue
    const held = newest.get(subject)
    if (held === undefined || t.createdAt > held.createdAt) newest.set(subject, t)
  }
  return newest
}

/** The stories whose newest claimant thread ended blocked, with each one's GitHub state from `stateOf`, ordered by subject. */
export function auditBlockedClaims(threads: readonly AuditThread[], stateOf: (subject: SubjectKey) => AuditStoryState): BlockedClaimsAudit {
  const claims: BlockedClaim[] = []
  for (const [subject, t] of newestClaimants(threads)) {
    const messages = [{ id: t.threadId, role: 'assistant' as const, createdAt: t.createdAt, text: t.text, streaming: false, createdBy: null }]
    if (!endedBlockedByText({ pullRequests: t.hasPullRequest ? [{ repo: repoOfStory(subject), number: 0, source: 'branch' as const }] : [], messages })) continue
    const github = stateOf(subject)
    claims.push({ subject, threadId: t.threadId, state: github.state, mergedPr: github.mergedPr, carriedDoneLine: carriesDoneLine(t.text) })
  }
  claims.sort((a, b) => (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0))
  return {
    claims,
    loseAutoClose: claims.filter((c) => c.carriedDoneLine).length,
    closedWithoutPr: claims.filter((c) => c.state === 'closed' && !c.mergedPr).length,
  }
}
