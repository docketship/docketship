// docketship#133: the hub's `system/readiness` service. It runs the readiness check list (`src/readiness/checks.ts`) once at start and once an hour after, and serves the newest results at `GET /api/system/readiness`.
import { NotFound } from '@feathersjs/errors'
import { READINESS_IDS, type ReadinessReport } from '../../../src/readiness/checks.ts'
import type { StartLoop } from './jittered-loop.ts'

const READINESS_PERIOD_MS = 3_600_000

export interface ReadinessOptions {
  /** Runs the check list once. The hub's own probes live in the caller (`serve-live.ts`). */
  run(): Promise<ReadinessReport>
  /** Arms the hourly run. Default: no loop, so only the first run happens. */
  loop?: StartLoop
}

/** One failed result per id: what the hub serves when the run itself threw, so a broken probe reads as a failure and not as silence. */
function failedRun(error: unknown, now: Date): ReadinessReport {
  const message = error instanceof Error ? error.message : String(error)
  return { checkedAt: now.toISOString(), results: Object.fromEntries(READINESS_IDS.map((id) => [id, { status: 'fail', summary: `${id}: the readiness run failed: ${message}`, fix: "read the hub's log, then restart the hub" }])) as ReadinessReport['results'] }
}

export const createReadinessService = (options: ReadinessOptions | undefined, now: () => Date) => {
  if (options === undefined) {
    return {
      close(): void {},
      async find(): Promise<ReadinessReport> {
        throw new NotFound('This hub runs no readiness checks')
      },
    }
  }
  let newest: ReadinessReport | undefined
  let running: Promise<void> | undefined
  const once = (): Promise<void> => {
    running ??= Promise.resolve()
      .then(() => options.run())
      .then((report) => void (newest = report), (error: unknown) => void (newest = failedRun(error, now())))
      .finally(() => void (running = undefined))
    return running
  }
  const first = once()
  const stop = options.loop?.(once, READINESS_PERIOD_MS)
  return {
    /** Stops the hourly loop. */
    close(): void {
      stop?.()
    },
    /** The newest results; the first read waits for the first run. */
    async find(): Promise<ReadinessReport> {
      if (newest === undefined) await first
      return newest ?? failedRun(new Error('no run finished'), now())
    },
  }
}
