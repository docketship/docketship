// docketship#2877: the launches this hub sent to each machine in the last 3 minutes. A machine's load average moves slowly, so each launch counts as load (`PENDING_START_LOAD`) until it ages out.

/** How long a launch counts toward its machine's load. */
export const PENDING_START_MS = 3 * 60_000

export interface PendingStarts {
  /** Notes a launch sent to `machine` now. */
  record(machine: string): void
  /** The launches sent to `machine` less than `PENDING_START_MS` ago. */
  count(machine: string): number
}

export function createPendingStarts(now: () => number): PendingStarts {
  const byMachine = new Map<string, number[]>()
  const live = (machine: string): number[] => {
    const key = machine.toLowerCase()
    const at = now()
    const kept = (byMachine.get(key) ?? []).filter((started) => at - started < PENDING_START_MS)
    byMachine.set(key, kept)
    return kept
  }
  return {
    record: (machine) => void live(machine).push(now()),
    count: (machine) => live(machine).length,
  }
}
