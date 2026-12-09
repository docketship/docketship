// #1133: the pure edge reducers. `issue_comment`, `sub_issues` and `issue_dependencies` each patch one held issue
// without carrying a whole issue payload, so they have their own reducer rather than going through `reduce.ts`.
// Input is the mirror's issues and one event; output is the next list and what changed. No I/O, no clock.
import { z } from 'zod'
import type { MirrorComment, MirrorIssue, WebhookEvent } from './types.js'

const RepoSchema = z.object({ full_name: z.string().min(1) })
/** The part of an issue object these events carry: the number, the repo it lives in, and the time it changed. GitHub's own payloads name the repo in `repository_url`. */
const IssueRefSchema = z.object({
  number: z.number().int(),
  updated_at: z.string().optional(),
  repository: RepoSchema.optional(),
  repository_url: z.string().optional(),
})
const CommentSchema = z.object({
  id: z.number().int().nullable().optional(),
  body: z.string().nullable().optional(),
  created_at: z.string().optional(),
  user: z.object({ login: z.string() }).nullable().optional(),
})

const CommentPayloadSchema = z.object({
  action: z.string().optional(),
  issue: IssueRefSchema,
  comment: CommentSchema,
})
/** docketship#5065: the fields a sub-issue entry needs from the payload, for a child the mirror does not hold because it is in another repo. */
const SubIssueRefSchema = IssueRefSchema.extend({
  title: z.string().optional(),
  state: z.enum(['open', 'closed']).optional(),
  state_reason: z.string().nullish(),
  body: z.string().nullish(),
  labels: z.array(z.object({ name: z.string() })).optional(),
})
const SubIssuePayloadSchema = z.object({
  action: z.string().optional(),
  sub_issue: SubIssueRefSchema,
  parent_issue: IssueRefSchema,
})
const DependencyPayloadSchema = z.object({
  action: z.string().optional(),
  blocked_issue: IssueRefSchema,
  blocking_issue: IssueRefSchema.extend({
    state: z.enum(['open', 'closed']).optional(),
  }),
})

const IssuesEventNumberSchema = z.object({ issue: z.object({ number: z.number().int() }) })

/**
 * docketship#2744: the issue numbers an issue event's reducer looks up: the issue of an `issues` or `issue_comment` event, both ends of a `sub_issues` or
 * `issue_dependencies` event. The router reads only these, so a delivery decodes a few issues instead of the repo's whole set. A payload the reducer cannot
 * parse names none; its reducer rejects it the same way with no issues.
 */
export function issueNumbersOfEvent(event: WebhookEvent): number[] {
  const numbers = (refs: Array<{ number: number }>): number[] => [...new Set(refs.map((ref) => ref.number))]
  if (event.event === 'issues') {
    const parsed = IssuesEventNumberSchema.safeParse(event.payload)
    return parsed.success ? [parsed.data.issue.number] : []
  }
  if (event.event === 'issue_comment') {
    const parsed = CommentPayloadSchema.safeParse(event.payload)
    return parsed.success ? [parsed.data.issue.number] : []
  }
  if (event.event === 'sub_issues') {
    const parsed = SubIssuePayloadSchema.safeParse(event.payload)
    return parsed.success ? numbers([parsed.data.parent_issue, parsed.data.sub_issue]) : []
  }
  if (event.event === 'issue_dependencies') {
    const parsed = DependencyPayloadSchema.safeParse(event.payload)
    return parsed.success ? numbers([parsed.data.blocked_issue, parsed.data.blocking_issue]) : []
  }
  return []
}

export interface EdgeReduction {
  issues: MirrorIssue[]
  changed: number[]
  removed: number[]
  /** True when the payload cannot carry the whole edge graph, so the consumer should backfill once. */
  needsBackfill: boolean
}

const byNumber = (a: { number: number }, b: { number: number }): number => a.number - b.number

/** The repo an issue object names, when that is not the payload's own repo — the key the mirror files it under. A number there says nothing about the held issue with that number (docketship#5065). */
export function otherRepo(ref: { repository?: { full_name?: unknown } | undefined; repository_url?: unknown }, repo: string): string | undefined {
  const url = typeof ref.repository_url === 'string' ? /\/repos\/([^/]+\/[^/]+)$/.exec(ref.repository_url)?.[1] : undefined
  const full = typeof ref.repository?.full_name === 'string' ? ref.repository.full_name : url
  if (full === undefined || full.toLowerCase() === repo.toLowerCase()) return undefined
  return full
}

/** True when the held entry names the issue `number` of `other` (the event's own repo when undefined). */
const sameIssue = (held: { number: number; repo?: string }, number: number, other: string | undefined, repo: string): boolean =>
  held.number === number && (held.repo ?? repo).toLowerCase() === (other ?? repo).toLowerCase()

/** The sub-issue entry of a child in another repo, from the payload; null when the payload carries too little to write one. */
function farSubIssueOf(ref: z.infer<typeof SubIssueRefSchema>, repo: string): NonNullable<MirrorIssue['subIssues']>[number] | null {
  if (ref.title === undefined || ref.state === undefined) return null
  return {
    number: ref.number,
    title: ref.title,
    state: ref.state,
    ...(ref.state_reason === undefined ? {} : { stateReason: ref.state_reason }),
    body: ref.body ?? '',
    labels: (ref.labels ?? []).map((label) => label.name),
    repo,
    ...(ref.updated_at === undefined ? {} : { updatedAt: ref.updated_at }),
  }
}

/** The comment the payload describes; a missing body reads as empty and missing metadata stays absent. */
function commentOf(raw: z.infer<typeof CommentSchema>, id: number): MirrorComment {
  return {
    id,
    body: raw.body ?? '',
    ...(raw.created_at === undefined ? {} : { createdAt: raw.created_at }),
    ...(raw.user?.login === undefined ? {} : { author: raw.user.login }),
  }
}

function withUpdatedAt(issue: MirrorIssue, updatedAt: string | undefined): MirrorIssue {
  return updatedAt === undefined ? issue : { ...issue, updatedAt }
}

/** The next issues with each replacement swapped in by number, in number order. */
function replaceIssues(issues: readonly MirrorIssue[], replacements: ReadonlyMap<number, MirrorIssue>): MirrorIssue[] {
  return issues
    .map((issue) => replacements.get(issue.number) ?? issue)
    .sort(byNumber)
}

function reduction(issues: MirrorIssue[], changed: number[]): EdgeReduction {
  return { issues, changed: [...new Set(changed)].sort((a, b) => a - b), removed: [], needsBackfill: false }
}

/**
 * Applies one `issue_comment` event: `created` appends, `edited` replaces by id, `deleted` removes by id. Null means
 * the event cannot settle from this payload (a comment with no id, or an issue the mirror does not hold).
 */
export function applyCommentEvent(issues: readonly MirrorIssue[], event: WebhookEvent): EdgeReduction | null {
  if (event.event !== 'issue_comment') return null
  const parsed = CommentPayloadSchema.safeParse(event.payload)
  if (!parsed.success) return null
  const { issue: ref, comment: raw } = parsed.data
  const id = raw.id ?? null
  if (id === null) return null
  const existing = issues.find((issue) => issue.number === ref.number)
  if (existing === undefined) return null

  const action = parsed.data.action ?? event.action
  const comment = commentOf(raw, id)
  let comments: MirrorComment[]
  if (action === 'created') {
    comments = [...existing.comments.filter((held) => held.id !== id), comment]
  } else if (action === 'edited') {
    // A comment the mirror does not hold cannot be replaced; add it so the issue still lists what the payload names.
    comments = existing.comments.some((held) => held.id === id)
      ? existing.comments.map((held) => (held.id === id ? comment : held))
      : [...existing.comments, comment]
  } else if (action === 'deleted') {
    comments = existing.comments.filter((held) => held.id !== id)
  } else {
    return null
  }

  const issue = withUpdatedAt({ ...existing, comments }, ref.updated_at)
  return reduction(replaceIssues(issues, new Map([[issue.number, issue]])), [issue.number])
}

/** The parent pointer the mirror holds for a child, from the parent issue's own state and labels. */
function parentOf(parent: MirrorIssue): NonNullable<MirrorIssue['parent']> {
  return { number: parent.number, state: parent.state, labels: parent.labels.map((label) => label.name) }
}

/** The sub-issue entry the mirror holds for a child, from the child issue's own fields. */
function subIssueOf(child: MirrorIssue, repo: string | undefined): NonNullable<MirrorIssue['subIssues']>[number] {
  return {
    number: child.number,
    title: child.title,
    state: child.state,
    stateReason: child.stateReason,
    body: child.body,
    labels: child.labels.map((label) => label.name),
    ...(repo === undefined ? {} : { repo }),
    updatedAt: child.updatedAt,
  }
}

/**
 * Applies one `sub_issues` event: the parent's `subIssues` array and the child's `parent` pointer move together.
 * Null when an end the event's repo owns is not held, because the mirror cannot name the edge without it. An end in another repo is never looked up by number:
 * the mirror holds no parent pointer to another repo (docketship#5065), and lists a child there from the payload.
 */
export function applySubIssueEvent(issues: readonly MirrorIssue[], event: WebhookEvent): EdgeReduction | null {
  if (event.event !== 'sub_issues') return null
  const parsed = SubIssuePayloadSchema.safeParse(event.payload)
  if (!parsed.success) return null
  const { sub_issue: childRef, parent_issue: parentRef } = parsed.data
  const action = parsed.data.action ?? event.action
  // GitHub sends `sub_issue_added` and then `parent_issue_added` for one link; both name the same edge, so each applies it.
  const added = action === 'sub_issue_added' || action === 'parent_issue_added'
  if (!added && action !== 'sub_issue_removed' && action !== 'parent_issue_removed') return null

  const parentElsewhere = otherRepo(parentRef, event.repo)
  const childElsewhere = otherRepo(childRef, event.repo)
  const parent = parentElsewhere === undefined ? issues.find((issue) => issue.number === parentRef.number) : undefined
  const child = childElsewhere === undefined ? issues.find((issue) => issue.number === childRef.number) : undefined
  if ((parentElsewhere === undefined && parent === undefined) || (childElsewhere === undefined && child === undefined)) return null

  const replacements = new Map<number, MirrorIssue>()
  if (parent !== undefined) {
    const subIssues = (parent.subIssues ?? []).filter((held) => !sameIssue(held, childRef.number, childElsewhere, event.repo))
    if (added) {
      const entry = child !== undefined ? subIssueOf(child, undefined) : childElsewhere !== undefined ? farSubIssueOf(childRef, childElsewhere) : null
      if (entry === null) return null
      subIssues.push(entry)
    }
    subIssues.sort(byNumber)
    replacements.set(parent.number, withUpdatedAt({ ...parent, subIssues }, parentRef.updated_at))
  }
  // A removed parent in another repo leaves the held pointer, which names a parent in this repo.
  if (child !== undefined && (parent !== undefined || added)) {
    replacements.set(child.number, withUpdatedAt({ ...child, parent: added && parent !== undefined ? parentOf(parent) : null }, childRef.updated_at))
  }
  return reduction(replaceIssues(issues, replacements), [...replacements.keys()])
}

/**
 * Applies one `issue_dependencies` event, from either side of the edge: `blocked_by_*` and `blocking_*` both move the
 * blocked issue's `blockedBy` array. Null when the blocked issue is not held.
 */
export function applyDependencyEvent(issues: readonly MirrorIssue[], event: WebhookEvent): EdgeReduction | null {
  if (event.event !== 'issue_dependencies') return null
  const parsed = DependencyPayloadSchema.safeParse(event.payload)
  if (!parsed.success) return null
  const { blocked_issue: blockedRef, blocking_issue: blockingRef } = parsed.data
  const action = parsed.data.action ?? event.action
  if (action !== 'blocked_by_added' && action !== 'blocked_by_removed' && action !== 'blocking_added' && action !== 'blocking_removed') {
    return null
  }
  // docketship#5065: a blocked issue in another repo is not one this repo's mirror holds.
  if (otherRepo(blockedRef, event.repo) !== undefined) return reduction([...issues], [])
  const blocked = issues.find((issue) => issue.number === blockedRef.number)
  if (blocked === undefined) return null
  const added = action === 'blocked_by_added' || action === 'blocking_added'
  // The blocking issue need not be held; its own payload state is the fallback when the mirror has no copy.
  const blockerElsewhere = otherRepo(blockingRef, event.repo)
  const blocker = blockerElsewhere === undefined ? issues.find((issue) => issue.number === blockingRef.number) : undefined
  const entry = {
    number: blockingRef.number,
    state: blocker?.state ?? blockingRef.state ?? 'open',
    ...(blockerElsewhere === undefined ? {} : { repo: blockerElsewhere }),
  }

  const blockedBy = (blocked.blockedBy ?? []).filter((held) => !sameIssue(held, blockingRef.number, blockerElsewhere, event.repo))
  if (added) blockedBy.push(entry)
  blockedBy.sort(byNumber)

  const issue = withUpdatedAt({ ...blocked, blockedBy }, blockedRef.updated_at)
  return reduction(replaceIssues(issues, new Map([[issue.number, issue]])), [issue.number])
}