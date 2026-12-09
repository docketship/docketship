// docketship#4728: the settle runner's view of the automation ledger. The runner copies the ledger once to lay its own records over it, walks that copy once for every lookup a pass makes,
// and keeps both until the ledger list or its own records change. A pass with no record changed reads none of the ledger.
import type { AutomationRecord } from '../../../src/core/model.ts'

/** What a settle pass looks up in the ledger, each list and map in ledger order. */
export interface SettleReads {
  /** `due()`'s index: each thread's records. */
  byThread: ReadonlyMap<string, readonly AutomationRecord[]>
  /** The records `cancelledSettles` reads. */
  cancels: AutomationRecord[]
  pending: readonly AutomationRecord[]
  /** The archive reconcile's three maps, by thread: the settle record it goes by, the newest archive, and the newest archive ask still pending. */
  settles: ReadonlyMap<string, { rule: string; at: number }>
  archives: ReadonlyMap<string, number>
  asked: ReadonlyMap<string, { at: number; attempts: number }>
}

function readsFrom(automation: readonly AutomationRecord[]): SettleReads {
  const byThread = new Map<string, AutomationRecord[]>()
  const cancels: AutomationRecord[] = []
  const pending: AutomationRecord[] = []
  const settles = new Map<string, { rule: string; at: number }>()
  const archives = new Map<string, number>()
  const asked = new Map<string, { at: number; attempts: number }>()
  for (const r of automation) {
    const own = byThread.get(r.threadId)
    if (own === undefined) byThread.set(r.threadId, [r])
    else own.push(r)
    if (r.rule === 'settle-cancelled' || r.rule === 'stop-request') cancels.push(r)
    if (r.status === 'pending') pending.push(r)
    // docketship#4632: the date of a record of any other rule is never parsed.
    if (r.rule === 'archive-quiet') {
      const at = Date.parse(r.at)
      // A pending archive-quiet is an ask (the hub's, or an archive in flight), not an archive.
      if (r.status === 'pending') {
        if (at >= (asked.get(r.threadId)?.at ?? 0)) asked.set(r.threadId, { at, attempts: r.attempts ?? 1 })
      }
      else archives.set(r.threadId, Math.max(archives.get(r.threadId) ?? 0, at))
    }
    else if (r.rule.startsWith('settle-') && r.status !== 'pending' && r.status !== 'dropped') settles.set(r.threadId, { rule: r.rule, at: Date.parse(r.at) })
  }
  return { byThread, cancels, pending, settles, archives, asked }
}

interface Merge {
  base: readonly AutomationRecord[]
  length: number
  revision: number
  without: string | undefined
  merged: AutomationRecord[]
}

/**
 * `own` holds the records the runner wrote; the runner calls `changed()` after each write to it. `merged` lays them over `base` and leaves the record `without` out.
 * It hands back the same list until `base` (another list, or the same one grown) or `own` changes, so `reads` walks each merged list once.
 */
export function createSettleLedger(own: ReadonlyMap<string, AutomationRecord>) {
  let revision = 0
  // Two slots: a resend's check leaves its own record out, and must not push out the list every other check of the pass reads.
  let whole: Merge | undefined
  let partial: Merge | undefined
  const readsOf = new WeakMap<readonly AutomationRecord[], SettleReads>()
  return {
    changed(): void {
      revision += 1
    },
    merged(base: readonly AutomationRecord[], without?: string): AutomationRecord[] {
      const held = without === undefined ? whole : partial
      if (held !== undefined && held.base === base && held.length === base.length && held.revision === revision && held.without === without) return held.merged
      const kept = base.filter((r) => !own.has(r.commandId ?? '') && r.commandId !== without)
      const merged = [...kept, ...[...own].filter(([id]) => id !== without).map(([id, r]) => ({ ...r, commandId: id }))]
      const next = { base, length: base.length, revision, without, merged }
      if (without === undefined) whole = next
      else partial = next
      return merged
    },
    /** The lookups of a list `merged` returned. */
    reads(merged: readonly AutomationRecord[]): SettleReads {
      let reads = readsOf.get(merged)
      if (reads === undefined) {
        reads = readsFrom(merged)
        readsOf.set(merged, reads)
      }
      return reads
    },
  }
}
