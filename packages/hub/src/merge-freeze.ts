// docketship#4082 (reqts/merge-pause.md, design principle 0): a repo's `merge_freeze` windows hang two deadlines each, one at `from` and one at `to` (`RowDeadlines`, one timer per edge, no timer that walks
// the windows). The lane reads the windows against the clock on each pass, so a window already holds the merge; the deadline at `to` runs one pass at once, so the PR the freeze held lands without
// waiting for the next minute tick. `sync` runs with the policy snapshot a pass just read: it arms an edge not yet armed and cancels an edge whose window left the repo file (an edited file moves its etag and the snapshot).
import { freezeEdges } from '../../../src/core/merge-pause.ts'
import type { PolicySnapshot } from '../../../src/core/model.ts'
import type { RowDeadlines } from './row-deadlines.ts'

export interface MergeFreezeOptions {
  deadlines: RowDeadlines
  now: () => number
  /** Runs when a window opens or closes: one lane pass for `repo`. */
  onEdge: (repo: string, edge: 'open' | 'close') => void
}

export interface MergeFreeze {
  sync(policy: PolicySnapshot): void
}

export function createMergeFreeze(options: MergeFreezeOptions): MergeFreeze {
  /** The deadline keys armed now, each with its instant (epoch ms). */
  const armed = new Map<string, number>()
  return {
    sync(policy) {
      const live = new Set<string>()
      const now = new Date(options.now())
      for (const [repo, repoPolicy] of Object.entries(policy.repos)) {
        for (const window of repoPolicy.mergeFreeze ?? []) {
          for (const [edge, kind] of [[Date.parse(window.from), 'open'], [Date.parse(window.to), 'close']] as const) {
            if (!freezeEdges([window], now).includes(edge)) continue
            const key = `freeze:${repo}:${kind}:${new Date(edge).toISOString()}`
            live.add(key)
            if (armed.has(key)) continue
            armed.set(key, edge)
            options.deadlines.set(key, edge, () => {
              armed.delete(key)
              options.onEdge(repo, kind)
            })
          }
        }
      }
      // An edge already past is left to fire: its timer is about to run, or ran and removed its key.
      for (const [key, edge] of [...armed]) {
        if (live.has(key) || edge <= now.getTime()) continue
        armed.delete(key)
        options.deadlines.cancel(key)
      }
    },
  }
}
