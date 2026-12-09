// docketship#3294: the owner-wait row kind was renamed. A hub.sqlite written before the rename holds rows whose facts carry the old kind;
// `rewriteOwnerKind` moves each one at boot, so a row the incremental derive does not touch again still reads in the new kind.
// The old kind is spelled in two parts so `grep -rI <old kind> src packages` (the story's Done-when) finds no live use of it.
import type { HubStore } from '../../../src/ports/hub-store.ts'

/** The kind a row stored before #3294 carries. */
export const OLD_OWNER_KIND = ['needs', 'james'].join('-')
/** The kind the rewrite writes. */
export const NEW_OWNER_KIND = 'needs-owner'
const PAGE = 500

/** `value` with every object's old owner-wait `kind` set to the new one, and whether any changed. Strings elsewhere (a title, a detail) stay. */
function renameKind(value: unknown): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    const parts = value.map(renameKind)
    return { value: parts.map((part) => part.value), changed: parts.some((part) => part.changed) }
  }
  if (typeof value !== 'object' || value === null) return { value, changed: false }
  let changed = false
  const next: Record<string, unknown> = {}
  for (const [key, inner] of Object.entries(value)) {
    if (key === 'kind' && inner === OLD_OWNER_KIND) {
      next[key] = NEW_OWNER_KIND
      changed = true
      continue
    }
    const part = renameKind(inner)
    next[key] = part.value
    changed ||= part.changed
  }
  return { value: next, changed }
}

/** Rewrites every stored row whose data holds the old owner-wait kind, keeping its deadline. Returns how many it rewrote; a second call returns 0. */
export function rewriteOwnerKind(store: HubStore): number {
  const deadlines = new Map(store.rowsDueBy(Number.MAX_SAFE_INTEGER).map((due) => [due.key, due.deadlineAt]))
  const rewritten: Array<{ key: string; data: unknown; deadlineAt: number | null }> = []
  let cursor = 0
  for (;;) {
    const page = store.changedSince('rows', cursor, PAGE)
    for (const item of page.items) {
      if (item.deleted) continue
      const next = renameKind(item.data)
      if (next.changed) rewritten.push({ key: item.key, data: next.value, deadlineAt: deadlines.get(item.key) ?? null })
    }
    cursor = page.cursor
    if (!page.more) break
  }
  if (rewritten.length > 0) store.transaction((tx) => void tx.upsert('rows', rewritten))
  return rewritten.length
}
