// docketship#155: the launch rules computed each rule's picks again on every pass, about 4 s of a 300 s hub profile after #106. A rule's picks are a function of the inputs it reads and of the clock; this memo keeps the last answer
// of each rule and serves it again while every input is the same object and the clock has moved less than `PICKS_REUSE_MS`. It holds no I/O and reads no clock: the caller passes the instant.

/**
 * How long a rule's picks stay valid over inputs that did not change. The runner passes every 5 s at the least and runs a pass with no source moved only every `TICK_MS` (60 s), so a gate that a clock opens is
 * already noticed up to a minute late; the gates the picks read (retry pauses, the hourly window, ages in hours) are minutes or more. A launch never rests on a reused pick: `run` computes the pick again before it sends.
 */
export const PICKS_REUSE_MS = 30_000

interface Held {
  deps: readonly unknown[]
  at: number
  value: unknown
}

export interface PicksMemo {
  /** The value `compute` returns for `rule`: the last one when `deps` match it element by element (`Object.is`) and `atMs` is within `PICKS_REUSE_MS` after it, else a new one, which replaces it. */
  read<T>(rule: string, deps: readonly unknown[], atMs: number, compute: () => T): T
}

const sameDeps = (a: readonly unknown[], b: readonly unknown[]): boolean => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) if (!Object.is(a[i], b[i])) return false
  return true
}

export function createPicksMemo(): PicksMemo {
  const held = new Map<string, Held>()
  return {
    read<T>(rule: string, deps: readonly unknown[], atMs: number, compute: () => T): T {
      const last = held.get(rule)
      if (last !== undefined && atMs >= last.at && atMs - last.at < PICKS_REUSE_MS && sameDeps(last.deps, deps)) return last.value as T
      const value = compute()
      held.set(rule, { deps, at: atMs, value })
      return value
    },
  }
}
