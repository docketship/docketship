// docketship#2648 (reqts/hub-event-derive.md, rule 5): the changed-subject feed the hub's runners read instead of deriving or scanning every row.
// The incremental derive (`incremental-derive.ts`) says which subjects each pass touched; this module keeps one pending set per consumer, so each runner sees every subject once, however
// many passes happened between its own passes. A consumer's first take is a seed: every stored row, as a runner's first pass after a restart looks at the whole world once.
import type { Row, SubjectKey } from '../../../src/core/model.ts'
import type { IncrementalDerive } from './incremental-derive.ts'

/** What one `take` hands a consumer. */
export interface RowBatch {
  /** True on a consumer's first take: `subjects` holds every stored row's key. */
  seed: boolean
  /** The subjects touched since the consumer's last take, including subjects whose row was removed (`rowOf` answers undefined for those). */
  subjects: ReadonlySet<SubjectKey>
}

export interface RowFeed {
  /** Waits until the stored rows are current, then returns the subjects `consumer` has not seen and marks them seen. */
  take(consumer: string): Promise<RowBatch>
  /** Waits until the stored rows are current, and takes nothing from any consumer's set. A runner calls it right before an effect, so its last check reads the rows as of now. */
  settle(): Promise<void>
  /** The stored row of a subject, or undefined when it has none. One lookup, no scan. */
  rowOf(key: SubjectKey): Row | undefined
}

/** The feed over the incremental derive's `onChanged` events. It subscribes once, when created; `close` removes the subscription. */
export function createRowFeed(derive: Pick<IncrementalDerive, 'settle' | 'rows' | 'rowOf' | 'onChanged'>): RowFeed & { close(): void } {
  const pending = new Map<string, Set<SubjectKey>>()
  const stop = derive.onChanged((subjects) => {
    for (const set of pending.values()) for (const subject of subjects) set.add(subject)
  })
  return {
    async take(consumer) {
      const first = !pending.has(consumer)
      // Register before the settle, so a pass that runs during it lands in this consumer's set.
      const set = pending.get(consumer) ?? new Set<SubjectKey>()
      pending.set(consumer, set)
      await derive.settle()
      const subjects = new Set(set)
      set.clear()
      if (first) for (const row of derive.rows()) subjects.add(row.key)
      return { seed: first, subjects }
    },
    settle: () => derive.settle(),
    rowOf: (key) => derive.rowOf(key),
    close: stop,
  }
}
