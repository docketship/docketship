// Reads `.updater-tick.json`, the heartbeat `writeUpdaterTick` (src/producer/common/updater-state.ts) leaves in the live checkout. Only tests read it.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { UpdaterTick } from '../../src/producer/common/updater-state.js'

export function readUpdaterTick(dir: string): UpdaterTick | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, '.updater-tick.json'), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return null
    const { at, error } = parsed as Record<string, unknown>
    if (typeof at !== 'string') return null
    return { at, ...(typeof error === 'string' ? { error } : {}) }
  } catch {
    return null
  }
}
