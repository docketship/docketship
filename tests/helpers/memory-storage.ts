// #1433: one in-memory stand-in for the page's localStorage. Fourteen test files each held a private copy.
import type { AckStorage } from '../../src/page/ack-store.js'

/** A storage seeded with `initial`; `data` is the map behind it, for a test that reads what was written. */
export function memoryStorage(initial: Record<string, string> = {}): AckStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  }
}
