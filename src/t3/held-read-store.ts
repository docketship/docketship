// #1361: an environment's last good threads, kept in picker.db's `snapshot` table from the moment its read fails, so `docketship explain` (another process) can name them.

/** One held thread as `explain` prints it: the `status` and `latestRunId` the derive read from the environment's shell, and the PRs the thread links. */
interface HeldThread {
  id: string
  status: string
  latestRunId: string | null
  pulls: Array<{ repo: string; number: number }>
}

/** The record of one environment; its `snapshot.taken_at` is the instant of the last good read. */
export interface HeldRead {
  environment: string
  threads: HeldThread[]
}

/** The `snapshot.source` of one environment's record. */
export const heldReadSource = (environmentId: string): string => `remote-threads:${environmentId}`

