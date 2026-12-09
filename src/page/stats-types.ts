// docketship#2340: the shape `GET /api/replay/stats` answers (packages/hub/src/replay-stats.ts), as the /stats page reads it.
export interface StatRow {
  kind: string
  step: string
  name: string
  count: number
  medianMs: number
  p90Ms: number
  failureRate: number
  refusedRate: number
  loopRate: number | null
  threadIds: string[]
  failedThreadIds: string[]
  refusedThreadIds: string[]
  loopThreadIds: string[]
  /** The subject (`owner/repo#N`) of each thread the hub knows one for. Absent from a hub older than docketship#5082. */
  subjects?: Record<string, string>
  /** The newest failures of the step, newest first. `message` is null when the journal kept no error text. */
  recentFailures?: StatFailure[]
}

export interface StatFailure {
  at: string
  threadId: string
  subject: string
  outcome: string
  message: string | null
}

export interface ReplayStats {
  since: string | null
  rows: StatRow[]
}

export interface StatsApi {
  /** The statistics of the journal events at or after `since` (an ISO instant), or of all events when null. */
  stats(since: string | null): Promise<ReplayStats>
}
