// #1133: the reusable GitHub mirror's domain types. Nothing here imports the picker (`GraphIssue`, `OpenPr`) or a
// transport/store, so another tool can consume the same component without inheriting the picker's shapes.

/** One comment the mirror holds; `id` is GitHub's, so an edit or delete can replace the right one. */
export interface MirrorComment {
  id: number | null
  body: string
  createdAt?: string
  author?: string | null
}

/** One issue, as the mirror holds it. The graph edges are optional because a webhook payload does not carry them. */
export interface MirrorIssue {
  number: number
  title: string
  state: 'open' | 'closed'
  stateReason: string | null
  body: string
  url: string
  updatedAt: string
  createdAt?: string
  closedAt?: string | null
  labels: Array<{ name: string; color?: string }>
  assignees?: string[]
  comments: MirrorComment[]
  parent?: { number: number; state: 'open' | 'closed'; labels: string[] } | null
  blockedBy?: Array<{ number: number; state: 'open' | 'closed'; repo?: string }>
  /** docketship#4829: the open blockers GitHub counts and `blockedBy` leaves out; absent until a graph read carried the count. */
  unlistedBlockers?: number
  subIssues?: Array<{ number: number; title: string; state: 'open' | 'closed'; stateReason?: string | null; body: string; labels: string[]; repo?: string; updatedAt?: string }>
  /** #1180: the consumer's own fields. The core never reads or writes them; a reducer keeps them across an event it applies. */
  ext?: Record<string, unknown>
}

/** One open PR, as the mirror holds it. Checks are the aggregate the picker shows, not every check run. */
export interface MirrorPr {
  number: number
  title: string
  state: 'open' | 'closed' | 'merged'
  draft: boolean
  headSha: string
  headRef: string
  baseRef: string
  updatedAt: string
  labels: Array<{ name: string; color?: string }>
  checks: 'success' | 'failure' | 'pending' | 'neutral' | 'unknown'
  /** The PR body from the last `pull_request` delivery; absent for a record a full read wrote (that read's closing list is in `ext`). */
  body?: string
  /** #1180: the consumer's own fields; see `MirrorIssue.ext`. */
  ext?: Record<string, unknown>
}

/** #3274: a PR a Run step names, as the mirror holds it: `merged` is a closed PR GitHub merged, `base` the branch it targets. */
interface MirrorRunPr {
  state: 'open' | 'merged' | 'closed'
  base: string
}

/** The per-head check ETags a work read held, keyed by PR head sha or branch name. */
interface MirrorCheckEtags {
  runs: string | null
  statuses: string | null
}

/** A repo's non-issue record: the default branch, the ETag a reconciliation used, and resolved marker refs. The work side (#1138) shares the record: each side owns its own fields, and a save merges them. */
export interface MirrorMeta {
  repo: string
  defaultBranch: string | null
  etag: string | null
  markerRefs?: Record<string, 'open' | 'closed' | null>
  /** #3274: the state and base branch of the PRs an open story's Run step names that the story's own closing list does not hold, keyed `owner/repo#N` (lowercase); `null` = not found. Only a backfill or a PR delivery writes it. */
  runPrs?: Record<string, MirrorRunPr | null>
  /** #1138: the open-PR list etag of the last work read; absent when no work read has landed. */
  pullsEtag?: string | null
  /** #1138: the per-head check etags of the last work read; absent when none has landed. */
  checkEtags?: Record<string, MirrorCheckEtags>
  /** #1180: the consumer's own fields; each writer owns its own keys and a save merges them key by key. */
  ext?: Record<string, unknown>
}

/** What one ingest changed, so a consumer can apply a delta instead of reloading a repo. */
export interface MirrorChange {
  repo: string
  kind: 'issues' | 'prs' | 'meta'
  /** The numbers written. */
  numbers: number[]
  /** The numbers deleted. */
  removed: number[]
}

/** One webhook delivery, transport-neutral: `payload` is the state patch `webhookState` built, not the raw body. */
export interface WebhookEvent {
  /** GitHub's `X-GitHub-Delivery`. */
  id: string
  repo: string
  /** The GitHub event name (`issues`, `pull_request`, ...). */
  event: string
  action?: string
  payload: unknown
}

/** What `ingest` did: whether the event applied, whether the consumer must backfill graph edges, and the change. */
export interface IngestResult {
  applied: boolean
  needsBackfill: boolean
  change: MirrorChange | null
}