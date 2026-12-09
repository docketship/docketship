// docketship#5214: `hub serve` gives its shutdown SHUTDOWN_DEADLINE_MS after the stop signal. A step still running then is named in the log and the process exits anyway,
// so a step that hangs ends the hub within the deadline rather than at systemd's 90 s SIGKILL (or never, under launchd).

/** How long a stopping hub may take before it exits regardless. */
export const SHUTDOWN_DEADLINE_MS = 10_000

export interface ShutdownDeadlineOptions {
  /** Default SHUTDOWN_DEADLINE_MS. */
  deadlineMs?: number
  log: (line: string) => void
  exit: (code: number) => void
  /** Runs `run` once after `ms`; answers its cancel. The live timer is unref'd, so it never holds a process open that would otherwise exit. */
  schedule: (run: () => void, ms: number) => () => void
  /** What still holds the process open (`process.getActiveResourcesInfo()`), logged when every step finished and the process is still up at the deadline. */
  openHandles: () => string[]
}

export interface ShutdownDeadline {
  /** The step now running; the deadline's log line names the last one given. */
  step(name: string): void
  /** Every step finished; the process should now exit with `code`. The deadline stays armed: a process still up when it passes exits with `code`. */
  finished(code: number): void
  cancel(): void
}

/** Arms the shutdown deadline. Call it when the stop signal arrives. */
export function startShutdownDeadline(options: ShutdownDeadlineOptions): ShutdownDeadline {
  const deadlineMs = options.deadlineMs ?? SHUTDOWN_DEADLINE_MS
  const span = deadlineMs % 1000 === 0 ? `${deadlineMs / 1000} s` : `${deadlineMs} ms`
  let current = 'start'
  let finishedCode: number | undefined
  const cancel = options.schedule(() => {
    if (finishedCode === undefined) {
      options.log(`hub: shutdown did not finish within ${span}; still running: ${current}; exiting`)
      options.exit(1)
      return
    }
    const open = options.openHandles()
    options.log(`hub: every step finished, but the process was still up ${span} after the stop; open: ${open.length === 0 ? 'nothing reported' : open.join(', ')}; exiting`)
    options.exit(finishedCode)
  }, deadlineMs)
  return {
    step(name) {
      current = name
    },
    finished(code) {
      finishedCode = code
    },
    cancel,
  }
}
