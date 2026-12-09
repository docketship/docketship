// #1133: the pure `issues` reducer. Input is the mirror's issues and one event; output is the next list and what
// changed. No I/O, no clock, no picker types, so a test can call it directly and a store can replay it.
import { z } from 'zod'
import type { MirrorIssue, WebhookEvent } from './types.js'

const LabelSchema = z.object({ name: z.string(), color: z.string().optional() })
const IssuePayloadSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  state: z.enum(['open', 'closed']),
  state_reason: z.string().nullable().optional(),
  body: z.string().nullable().optional(),
  html_url: z.string(),
  updated_at: z.string(),
  created_at: z.string().optional(),
  closed_at: z.string().nullable().optional(),
  labels: z.array(LabelSchema).optional(),
  assignees: z.array(z.object({ login: z.string() })).optional(),
})
const IssuesStateSchema = z.object({ action: z.string().optional(), issue: IssuePayloadSchema })

export interface IssuesReduction {
  issues: MirrorIssue[]
  changed: number[]
  removed: number[]
  /** True when the payload cannot carry graph edges (a new or transferred issue), so the consumer should backfill once. */
  needsBackfill: boolean
}

const byNumber = (a: MirrorIssue, b: MirrorIssue): number => a.number - b.number

/** The mirror issue one `issues` payload describes; comments and edges come from the held copy when it has them. */
function fromPayload(raw: z.infer<typeof IssuePayloadSchema>): MirrorIssue {
  return {
    number: raw.number,
    title: raw.title,
    state: raw.state,
    stateReason: raw.state_reason ?? null,
    body: raw.body ?? '',
    url: raw.html_url,
    updatedAt: raw.updated_at,
    ...(raw.created_at === undefined ? {} : { createdAt: raw.created_at }),
    ...(raw.closed_at === undefined ? {} : { closedAt: raw.closed_at }),
    labels: raw.labels ?? [],
    ...(raw.assignees === undefined ? {} : { assignees: raw.assignees.map((user) => user.login) }),
    comments: [],
  }
}

/**
 * Applies one `issues` event. Null means the reducer cannot settle it from this payload alone (a malformed patch, a
 * transferred repo, or an update to an issue the mirror does not hold), and the caller should backfill the repo.
 */
export function applyIssuesEvent(issues: readonly MirrorIssue[], event: WebhookEvent): IssuesReduction | null {
  if (event.event !== 'issues') return null
  const parsed = IssuesStateSchema.safeParse(event.payload)
  if (!parsed.success) return null
  const { action, issue: raw } = parsed.data
  const existing = issues.find((issue) => issue.number === raw.number)

  if (action === 'deleted') {
    if (existing === undefined) return { issues: [...issues], changed: [], removed: [], needsBackfill: false }
    return { issues: issues.filter((issue) => issue.number !== raw.number), changed: [], removed: [raw.number], needsBackfill: false }
  }
  if (action === 'opened') {
    // A duplicate or an edit races the open; let the caller read once rather than guess.
    if (existing !== undefined) return null
    const issue = fromPayload(raw)
    return { issues: [...issues, issue].sort(byNumber), changed: [issue.number], removed: [], needsBackfill: true }
  }
  // An update to an issue the mirror does not hold cannot preserve its comments or edges.
  if (existing === undefined) return null
  const issue: MirrorIssue = {
    ...fromPayload(raw),
    comments: existing.comments,
    ...(existing.parent === undefined ? {} : { parent: existing.parent }),
    ...(existing.blockedBy === undefined ? {} : { blockedBy: existing.blockedBy }),
    ...(existing.unlistedBlockers === undefined ? {} : { unlistedBlockers: existing.unlistedBlockers }),
    ...(existing.subIssues === undefined ? {} : { subIssues: existing.subIssues }),
    ...(existing.ext === undefined ? {} : { ext: existing.ext }),
  }
  return {
    issues: issues.map((held) => (held.number === issue.number ? issue : held)),
    changed: [issue.number],
    removed: [],
    needsBackfill: false,
  }
}