// docketship#3020: macOS memory pressure, read from the kernel's own signal. A free-byte count leaves out inactive and purgeable memory, so it reads low while the system is fine and high while it compresses.
// `sysctl -n kern.memorystatus_vm_pressure_level` answers 1 (normal), 2 (warn) or 4 (critical). The hub admits a thread only while it reads `normal`.
import type { MemoryPressure } from '@docketship/contracts'

const SYSCTL_ARGS = ['-n', 'kern.memorystatus_vm_pressure_level'] as const

const LEVELS: Readonly<Record<string, MemoryPressure>> = { '1': 'normal', '2': 'warn', '4': 'critical' }

/** The memory pressure `run` reports, where `run(args)` answers the stdout of `sysctl` with `args`. Undefined when the runner fails (a host without that sysctl) or prints a level that is not 1, 2 or 4. */
export async function readMemoryPressure(run: (args: readonly string[]) => Promise<string>): Promise<MemoryPressure | undefined> {
  try {
    return LEVELS[(await run(SYSCTL_ARGS)).trim()]
  } catch {
    return undefined
  }
}
