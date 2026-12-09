// The keyed diff of the page's row events (the approach of `options/diff.ts`, keyed by subject key). Pure, with no node imports, so the
// bridge builds the `diff` event with it and the page applies the event with it.
import type { SubjectKey } from './model.js'
import type { PageHealth, PageRow } from './page-rows-types.js'

/**
 * The rows of `next` that are new or differ from `prev`, in `next`'s order, and the keys of `prev` that `next` lacks. docketship#2873: a row that is the same object on both sides is
 * unchanged and is not serialized; the hub's rows compute hands an unchanged row out as the same object.
 */
export function diffPageRows(prev: readonly PageRow[], next: readonly PageRow[]): { upsert: PageRow[]; remove: SubjectKey[] } {
  const before = new Map(prev.map((r) => [r.key, r]))
  const upsert = next.filter((r) => {
    const held = before.get(r.key)
    return held !== r && (held === undefined || JSON.stringify(held) !== JSON.stringify(r))
  })
  const keys = new Set(next.map((r) => r.key))
  const remove = prev.filter((r) => !keys.has(r.key)).map((r) => r.key)
  return { upsert, remove }
}

/** Replaces each upserted row in place, appends the new ones, and drops each removed key. */
export function applyPageRowsDiff(prev: readonly PageRow[], diff: { upsert: readonly PageRow[]; remove: readonly SubjectKey[] }): PageRow[] {
  const incoming = new Map(diff.upsert.map((r) => [r.key, r]))
  const gone = new Set(diff.remove)
  const kept = prev.filter((r) => !gone.has(r.key)).map((r) => incoming.get(r.key) ?? r)
  const have = new Set(kept.map((r) => r.key))
  return [...kept, ...diff.upsert.filter((r) => !have.has(r.key) && !gone.has(r.key))]
}

/** The parts of a store probe that are news: its timings move every probe, and a `degraded` reason quotes them (docketship#5122). */
const storeState = (store: PageHealth['store']): unknown => (store === null ? null : [store.backend, store.status, store.path, store.status === 'down' ? store.reason : null])

/** True when two healths differ in anything but `asOf`, which moves on every derive, and the timings of the store probe. */
export function healthChanged(prev: PageHealth, next: PageHealth): boolean {
  const compared = (health: PageHealth): string => JSON.stringify({ ...health, asOf: '', store: storeState(health.store) })
  return compared(prev) !== compared(next)
}
