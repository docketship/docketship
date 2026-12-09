// docketship#824: the data `docketship audit` reads for one repo and one window. Each reader (T3 db, picker.db, gh) returns these shapes, so the measures need no I/O.
import type { Checks, PrSnapshot } from '../core/model.js'

export interface AuditWindow {
  /** ISO instant, inclusive. */
  since: string
  /** ISO instant, exclusive. */
  until: string
}

export interface T3Item {
  type: string
  status: string | null
  /** The item's `updated_at`. */
  at: string
  payload: Record<string, unknown>
}

export interface T3AuditThread {
  threadId: string
  createdAt: string
  repo: string | null
  story: number | null
  items: T3Item[]
}

export interface LedgerFailure {
  rule: string
  subject: string
  at: string
}

export interface AuditPr extends Pick<PrSnapshot, 'number' | 'url' | 'title' | 'isDraft' | 'mergeable' | 'reviewDecision' | 'headRef' | 'baseRef' | 'headSha' | 'labels' | 'createdAt' | 'body' | 'files' | 'filesTruncated' | 'pendingStatus'> {
  checks: Checks
  /** The committer date of the head commit. */
  lastPushAt: string
  /** Names of the checks that failed; absent when the reader did not collect them. */
  failing?: string[]
}

export interface AuditIssue {
  number: number
  labels: string[]
  body: string
  comments: string[]
  updatedAt: string
}

export interface Measure {
  id: string
  label: string
  value: string
  target: string
  /** True when the value is past the target; a target of `-` or `falling` is never over. */
  over: boolean
}
