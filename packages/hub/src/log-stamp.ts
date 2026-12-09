// The hub's log lines carry the time they were written. Before this, a stall's start and end could be read only from the relay lines' own delivery stamps.

/** `line` with the ISO time `at` in front. */
export const stampLine = (at: Date, line: string): string => `${at.toISOString()} ${line}`

type ConsoleLike = Pick<Console, 'log' | 'warn' | 'error'>

/** Replaces `log`, `warn` and `error` on `target` with versions that put `now()` in front of a string first argument (or before the arguments when the first is not a string). */
export function stampConsole(target: ConsoleLike, now: () => Date): void {
  for (const name of ['log', 'warn', 'error'] as const) {
    const write = target[name].bind(target)
    target[name] = (...args: unknown[]): void => {
      const [first, ...rest] = args
      if (typeof first === 'string') write(stampLine(now(), first), ...rest)
      else write(now().toISOString(), ...args)
    }
  }
}
