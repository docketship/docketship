// docketship#316: the daily status review's thread kinds. It compares the agent threads the hub holds with the rows and issues it holds, and lists each mismatch with the repair the hub would make,
// or the owner step that clears it. Nothing here repairs: the result is a list. Pure: no clock, no I/O.
// Every repair entry skips a thread the owner may hold (`ownerHoldsThread`): pinned, running, asking, started or typed in by the owner, or with facts the hub could not read.
import { ownerHoldsThread } from './closed-sweep.js'
import type { AutomationRecord, IssueFacts, PrSnapshot, Row, SubjectKey, ThreadFacts, ThreadLaunch } from './model.js'
import { storyNumberOfBranch } from './story-branch.js'
import { newestAssistantMessage, subjectOf } from './work.js'

/** The part of a derived row the review reads. */
export type StatusReviewRow = Pick<Row, 'key' | 'kind' | 'state'> & { presentation: Pick<Row['presentation'], 'section'> }

export type ThreadStallKind = 'thread-outlives-subject' | 'thread-superseded' | 'thread-ended-silent' | 'owner-step-waiting' | 'after-merge-step'

interface ThreadStall {
  kind: ThreadStallKind
  /** The subject key of the story or PR the entry sits on. */
  subject: SubjectKey
  /** The thread the entry is about; absent on an owner step no thread carries. */
  threadId?: string
  /** The repair the hub would make: `settle` the thread, or `restart` the row's work. Absent on an owner step. */
  repair?: 'settle' | 'restart'
  /** docketship#318: the instant (ISO) an owner step began to wait. Set on `owner-step-waiting` and `after-merge-step`; absent on every other kind. */
  since?: string
  detail: string
  clears: string
}

interface ThreadReviewInput {
  now: Date
  issues: readonly IssueFacts[]
  prs: readonly Pick<PrSnapshot, 'key' | 'headRef' | 'closes'>[]
  rows: readonly StatusReviewRow[]
  /** Every thread the hub holds. Absent or empty: no thread entry is listed. */
  threads?: readonly ThreadFacts[]
  launches?: readonly ThreadLaunch[]
  automation?: readonly AutomationRecord[]
}

/** An owner step reports once it has waited more than this long. */
const OWNER_STEP_WAIT_MS = 3 * 24 * 60 * 60_000

const AFTER_MERGE = /after[ -]merge|post-merge|<merge sha>/i

const lower = (key: string): string => key.toLowerCase()
const refOf = (issue: IssueFacts): string => `${issue.repo.toLowerCase()}#${issue.number}`
const createdMs = (thread: ThreadFacts): number => Date.parse(thread.createdAt)

const byEntry = (a: ThreadStall, b: ThreadStall): number => (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : (a.threadId ?? '') < (b.threadId ?? '') ? -1 : (a.threadId ?? '') > (b.threadId ?? '') ? 1 : 0)

/** The thread entries of the state, grouped by kind in the order of {@link ThreadStallKind}, each group in subject and thread order. */
export function reviewThreadStalls(input: ThreadReviewInput): ThreadStall[] {
  const issueOf = new Map(input.issues.map((issue) => [lower(issue.key), issue]))
  const rowOf = new Map(input.rows.map((row) => [lower(row.key), row]))
  const threads = input.threads ?? []
  const threadOf = new Map(threads.map((t) => [t.threadId, t]))
  const launches = input.launches ?? []
  const sent = new Set((input.automation ?? []).flatMap((r) => (r.messageId != null ? [r.messageId] : [])))
  // The PRs an issue was finished by: its merged ones, and on a closed issue each linked PR the snapshot holds no open PR for. The stored link of a merged PR can still read open.
  const openPrs = new Set(input.prs.map((pr) => lower(pr.key)))
  const finishedPrs = (issue: IssueFacts): string[] => [
    ...(issue.mergedPrs ?? []).map((n) => lower(`pr:${issue.repo}#${n}`)),
    ...(issue.state === 'closed' ? issue.closingPrs.map((p) => lower(`pr:${p.repo}#${p.number}`)).filter((key) => !openPrs.has(key)) : []),
  ]
  // The issue a finished PR closed, by the PR's key.
  const mergedInto = new Map<string, IssueFacts>()
  for (const issue of input.issues) for (const key of finishedPrs(issue)) mergedInto.set(key, issue)
  // The subjects an open PR is or names: a thread of one is not past its work.
  const named = new Set<string>()
  for (const pr of input.prs) {
    named.add(lower(pr.key))
    for (const key of pr.closes) named.add(lower(key))
    const branch = storyNumberOfBranch(pr.headRef)
    const repo = /^pr:([^#]+)#/.exec(pr.key)?.[1]
    if (branch !== null && repo !== undefined) named.add(lower(`story:${repo}#${branch}`))
  }

  /** The issue a thread's subject stands for: the story itself, or the story a merged PR closed. */
  const issueOfSubject = (subject: SubjectKey): IssueFacts | undefined => issueOf.get(lower(subject)) ?? mergedInto.get(lower(subject))
  const held = (thread: ThreadFacts): boolean => ownerHoldsThread(thread, launches, sent, input.now)
  const carries = (subject: SubjectKey, threadId: string): boolean => {
    const row = rowOf.get(lower(subject))
    return row !== undefined && row.state.kind === 'busy' && 'thread' in row.state.work && row.state.work.thread.threadId === threadId && row.state.facts.kind !== 'closed'
  }

  // (e) A story whose merged PR left an after-merge step: an unanswered post-merge bullet, an unaccepted owner item, or a thread message that names the step.
  const afterMerge: ThreadStall[] = []
  const afterMergeIssues = new Set<string>()
  for (const issue of input.issues) {
    const merged = finishedPrs(issue).length > 0
    const mine = threads.filter((t) => !held(t) && t.settledAt === null && issueOfSubject(subjectOf(t.threadId) ?? ('' as SubjectKey))?.key === issue.key)
    const naming = merged ? mine.find((t) => AFTER_MERGE.test(newestAssistantMessage(t, false)?.text ?? '')) : undefined
    const bullet = (issue.closedAsks ?? []).length > 0
    const item = merged && issue.reviewItems.length > 0
    if (!bullet && !item && naming === undefined) continue
    afterMergeIssues.add(issue.key)
    const carrier = naming ?? mine[0]
    afterMerge.push({
      kind: 'after-merge-step',
      subject: issue.key,
      since: issue.updatedAt,
      ...(carrier === undefined ? {} : { threadId: carrier.threadId }),
      detail: `${refOf(issue)} has an after-merge step left: ${bullet ? 'an unanswered post-merge question' : item ? 'an unaccepted owner item' : 'its thread names the step'}`,
      clears: `finish the after-merge step on ${issue.url}; its thread is not settled until then`,
    })
  }

  const outlives: ThreadStall[] = []
  const superseded: ThreadStall[] = []
  for (const thread of threads) {
    const subject = subjectOf(thread.threadId)
    if (subject === null || held(thread)) continue
    const issue = issueOfSubject(subject)
    if (issue !== undefined && afterMergeIssues.has(issue.key)) continue
    if (named.has(lower(subject)) || carries(subject, thread.threadId)) continue
    const closedStory = issue !== undefined && issue.state === 'closed'
    const mergedPr = mergedInto.has(lower(subject))
    if (closedStory || mergedPr) {
      outlives.push({
        kind: 'thread-outlives-subject',
        subject,
        threadId: thread.threadId,
        repair: 'settle',
        detail: `thread ${thread.threadId} is unsettled while ${subject} is ${mergedPr ? 'merged' : 'closed'}`,
        clears: `the hub would settle thread ${thread.threadId} (the settle-closed send)`,
      })
      continue
    }
    const row = rowOf.get(lower(subject))
    const current = row?.state.kind === 'busy' && 'thread' in row.state.work ? row.state.work.thread.threadId : null
    const newer = current === null || current === thread.threadId ? undefined : threadOf.get(current)
    if (issue?.state === 'open' && newer !== undefined && createdMs(newer) > createdMs(thread)) {
      superseded.push({
        kind: 'thread-superseded',
        subject,
        threadId: thread.threadId,
        repair: 'settle',
        detail: `thread ${thread.threadId} is unsettled while the row of ${subject} carries the newer thread ${newer.threadId}`,
        clears: `the hub would settle thread ${thread.threadId}, which the row no longer carries`,
      })
    }
  }

  // `missing` is a `silent` ending no nudge will follow (docketship#314), so both are a thread that ended with no outcome.
  const NO_OUTCOME: ReadonlySet<string> = new Set(['silent', 'missing'])
  const silent: ThreadStall[] = []
  for (const row of input.rows) {
    if (row.kind !== 'story' || row.state.kind !== 'busy' || row.state.work.kind !== 'ended' || !NO_OUTCOME.has(row.state.work.ending.kind) || row.state.facts.kind === 'closed') continue
    const issue = issueOf.get(lower(row.key))
    const thread = threadOf.get(row.state.work.thread.threadId)
    if (issue?.state !== 'open' || thread === undefined || held(thread)) continue
    silent.push({
      kind: 'thread-ended-silent',
      subject: row.key,
      threadId: thread.threadId,
      repair: 'restart',
      detail: `thread ${thread.threadId} ended with no outcome while ${row.key} is open`,
      clears: `the hub would start the row's work again (the restart press on ${row.key})`,
    })
  }

  // (d) An owner step: a needs-you story row whose wait began more than 3 days ago. A wait that ended in a thread's last word counts from that word; any other wait counts from the issue's last change.
  const owner: ThreadStall[] = []
  for (const row of input.rows) {
    if (row.kind !== 'story' || row.presentation.section !== 'needs-you') continue
    const issue = issueOf.get(lower(row.key))
    if (issue?.state !== 'open') continue
    const since = row.state.kind === 'busy' && row.state.work.kind === 'ended' && row.state.work.endedAt !== undefined ? row.state.work.endedAt : issue.updatedAt
    const waitedMs = input.now.getTime() - Date.parse(since)
    if (!(waitedMs > OWNER_STEP_WAIT_MS)) continue
    owner.push({
      kind: 'owner-step-waiting',
      subject: row.key,
      since,
      detail: `${refOf(issue)} has waited ${Math.floor(waitedMs / (24 * 60 * 60_000))} days on the owner`,
      clears: `the owner step on ${issue.url}`,
    })
  }

  return [...outlives.sort(byEntry), ...superseded.sort(byEntry), ...silent.sort(byEntry), ...owner.sort(byEntry), ...afterMerge.sort(byEntry)]
}
