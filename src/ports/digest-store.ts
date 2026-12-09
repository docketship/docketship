// docketship#4096: what `docketship digest` reads from the hub store. `src/adapters/digest-store.ts` implements it over a read-only `hub.sqlite`. Every method reads; none writes.
import type { ScorecardDay } from '../core/scorecard.ts'

export interface DigestStore {
  /** The repo's day rows from `from` to `to` (UTC days, both included), ascending by day and metric. `repo` is compared without case. */
  days(repo: string, from: string, to: string): ScorecardDay[]
  /** The repo's visible rows (not hidden, not removed) counted by section, ascending by section name. */
  rowsBySection(repo: string): Array<{ section: string; count: number }>
  /**
   * Launches of the repo's subjects whose newest attempt began at or after `since` (an ISO time) and did not fail to start. The store keeps one launch record per story, so a story
   * launched twice today counts once.
   */
  launchesSince(repo: string, since: string): number
  close(): void
}
