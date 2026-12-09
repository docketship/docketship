// docketship#4067: the hub's check of GitHub for each card it serves on needs-you. The mirror can miss a close (a webhook that never arrived), so a card for a closed issue or a merged PR kept showing.
// Each needs-you row's issue or PR is read at most once per interval, four at a time. The answers feed `withServedNeeds` (a closed or merged subject leaves needs-you; an open one stamps when it was
// checked, which the card head shows as "checked N min ago"). A failed read leaves the card as it was.
import type { LiveCardState } from '../../../src/core/needs-served.ts'
import type { Row } from '../../../src/core/model.ts'
import { errorMessage } from '../../../src/util/errors.ts'

/** How long an answer stands before the next sync reads the card's subject again. */
const INTERVAL_MS = 5 * 60_000
const CONCURRENCY = 4
const KEY = /^(story|epic|pr):(.+)#(\d+)$/

export interface CardRefreshOptions {
  /** One read of the subject's state on GitHub; it throws when the read fails. `kind` is `story` or `epic` (an issue) or `pr`. */
  readState: (repo: string, kind: 'story' | 'epic' | 'pr', number: number) => Promise<LiveCardState['state']>
  now: () => number
  /** Called when a read changes a card's state from the last answer to closed or merged, so the next rows compute drops it. */
  onChange?: () => void
  warn: (message: string) => void
}

export interface CardRefresh {
  /** Starts a read for each needs-you issue or PR row whose last answer is older than the interval. */
  sync(rows: ReadonlyArray<Pick<Row, 'key' | 'presentation'>>): void
  /** The last answer for each card the hub has read. */
  live(): ReadonlyMap<string, LiveCardState>
  /** Resolves when every read a sync started has finished. */
  settled(): Promise<void>
}

export function createCardRefresh(options: CardRefreshOptions): CardRefresh {
  const answers = new Map<string, LiveCardState>()
  const startedAt = new Map<string, number>()
  const queue: string[] = []
  let active = 0
  let idle: Array<() => void> = []

  const pump = (): void => {
    while (active < CONCURRENCY && queue.length > 0) {
      const key = queue.shift()!
      const m = KEY.exec(key)
      if (m === null) continue
      active += 1
      options
        .readState(m[2]!, m[1] as 'story' | 'epic' | 'pr', Number(m[3]))
        .then((state) => {
          const before = answers.get(key)?.state
          answers.set(key, { state, checkedAt: new Date(options.now()).toISOString() })
          if (state !== 'open' && before !== state) options.onChange?.()
        })
        .catch((error: unknown) => options.warn(`card-refresh: reading ${key} failed: ${errorMessage(error)}`))
        .then(() => {
          active -= 1
          pump()
          if (active === 0 && queue.length === 0) {
            const waiting = idle
            idle = []
            for (const done of waiting) done()
          }
        })
    }
  }

  return {
    sync(rows) {
      for (const row of rows) {
        if (row.presentation.section !== 'needs-you' || KEY.exec(row.key) === null) continue
        const last = startedAt.get(row.key)
        if (last !== undefined && options.now() - last < INTERVAL_MS) continue
        startedAt.set(row.key, options.now())
        queue.push(row.key)
      }
      pump()
    },
    live: () => answers,
    settled: () => (active === 0 && queue.length === 0 ? Promise.resolve() : new Promise<void>((resolve) => idle.push(resolve))),
  }
}
