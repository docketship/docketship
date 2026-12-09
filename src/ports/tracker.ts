// docketship#4091: the seam between docketship and an issue tracker (reqts/policy-guards.md, "Tracker port"). PRs, checks and merges
// stay on GitHub for every tracker. The write methods of that design join this interface with their first caller.
import type { IssueFacts } from '../core/model.js'

export interface TrackerPort {
  /** The issues updated after `sinceCursor`, every issue for null. `cursor` is what the next call passes. */
  listIssues(sinceCursor: string | null): Promise<{ issues: IssueFacts[]; cursor: string | null }>
}
