// #2111, #2631: live updates over the `@feathersjs/socketio` transport. A source is a service that can say what changed since it last looked. The feed runs one pass over
// every source when it is woken, and only while a socket is connected, then publishes each change as a Feathers service event to the `authenticated` channel. A wake comes from
// the hub's own writes (a store commit, a ledger refresh that moved, an agent report, a health change, a changed viewer or epic prefix; `createWakeBus`) or from a source's own deadline (`wakeAt`: a row that
// changes with the clock alone). No timer fires on a period, so an idle hub does no work for a connected page. The rows service derives only when its stamp moved.

import { healthChanged } from '../../../src/core/page-rows-diff.ts'
import type { PageHealth } from '../../../src/core/page-rows-types.ts'

/** The event names a service emits to a client. */
type LiveEventName = 'created' | 'patched' | 'removed'

export interface LiveChange {
  event: LiveEventName
  data: unknown
}

/** A service that reports its own changes. `changes` returns what moved since the last call; `rebase` reads the current state as the new baseline, so the next `changes` reports only what moved after it. */
export interface LiveSource {
  /** The service path, as registered on the app (`api/rows`). */
  path: string
  changes(): Promise<readonly LiveChange[]>
  rebase(): Promise<void>
  /** The epoch millisecond at which this source changes with the clock alone, as of its last `changes` or `rebase`; undefined or Infinity when it has none. */
  wakeAt?(): number | undefined
}

/** The hub's write points call `wake` after a commit; the live feed subscribes. A listener that throws does not stop the others. */
export interface WakeBus {
  wake(): void
  subscribe(listener: () => void): () => void
}

export const createWakeBus = (): WakeBus => {
  const listeners = new Set<() => void>()
  return {
    wake() {
      for (const listener of [...listeners]) {
        try {
          listener()
        } catch {
          // A listener's failure is its own; the write that woke it has committed.
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }
}

export interface LiveFeedOptions {
  sources: readonly LiveSource[]
  /** The clock the deadline timer reads. Default `Date.now`. */
  now?: () => number
  publish: (path: string, change: LiveChange) => void
  onError: (error: unknown) => void
}

export interface LiveFeed {
  /** A socket joined: the first one rebases every source (the returned promise resolves when each baseline is read). A later socket resolves at once. */
  connected(): Promise<void>
  /** #2893: resolves when the baseline of the current first-socket connect is read; at once when no connect is pending. A page's snapshot read waits on it, so the snapshot is never newer than the baseline and a change after the snapshot is always diffed. */
  baselined(): Promise<void>
  /** A socket left: the last one cancels the deadline timer. */
  disconnected(): void
  /** Something a source reads has changed: runs one pass, or one more after the pass in flight. Ignored while no socket is connected. */
  wake(): void
  /** One pass over every source; resolves when its changes are published. Exposed so a test does not wait on a wake. */
  tick(): Promise<void>
  /** Cancels the deadline timer and waits for a pass in flight, so nothing publishes after it resolves. */
  stop(): Promise<void>
}

/** The least wait before a deadline wake: a derive that fails keeps its past deadline, and the feed must not spin on it. */
const MIN_DEADLINE_WAIT_MS = 1000

export const createLiveFeed = (options: LiveFeedOptions): LiveFeed => {
  const now = options.now ?? Date.now
  let sockets = 0
  let deadline: NodeJS.Timeout | undefined
  let running: Promise<void> | undefined
  /** A wake arrived while a pass ran; one more pass follows it. */
  let again = false
  /** The baselines of the current first-socket connect; a pass waits for them. */
  let ready: Promise<void> = Promise.resolve()

  const halt = (): void => {
    if (deadline !== undefined) clearTimeout(deadline)
    deadline = undefined
  }
  // One timeout at the earliest deadline any source names. It is re-armed after each pass, so a row that changes with the clock alone still reaches the page.
  const arm = (): void => {
    halt()
    if (sockets === 0) return
    let at = Infinity
    for (const source of options.sources) at = Math.min(at, source.wakeAt?.() ?? Infinity)
    if (!Number.isFinite(at)) return
    deadline = setTimeout(() => {
      deadline = undefined
      wake()
    }, Math.max(MIN_DEADLINE_WAIT_MS, at - now()))
    deadline.unref()
  }
  const pass = async (): Promise<void> => {
    await ready
    for (const source of options.sources) {
      try {
        for (const change of await source.changes()) options.publish(source.path, change)
      } catch (error) {
        options.onError(error)
      }
    }
    arm()
  }
  // A pass that is still running is not started twice.
  const tick = (): Promise<void> => (running ??= pass().finally(() => { running = undefined }))
  const wake = (): void => {
    if (sockets === 0) return
    if (running !== undefined) {
      again = true
      return
    }
    void tick().then(() => {
      if (!again) return
      again = false
      wake()
    })
  }

  return {
    connected() {
      sockets += 1
      if (sockets !== 1) return ready
      // The baseline is read now, not taken from whatever was held before an idle period; a failed read leaves that source to baseline at its first pass.
      ready = (async () => {
        for (const source of options.sources) await source.rebase().catch(options.onError)
        arm()
      })()
      return ready
    },
    baselined: () => ready,
    disconnected() {
      sockets = Math.max(0, sockets - 1)
      if (sockets === 0) {
        halt()
        again = false
      }
    },
    wake,
    tick,
    async stop() {
      sockets = 0
      again = false
      halt()
      await running
    },
  }
}

/**
 * The health source: one `patched` event on `api/system` with `{ id: 'health', health }`, the whole health (a small object), when it differs from the last one seen in anything but `asOf`
 * (`healthChanged`, as the bridge's stream decides). `version` is a cheap string over what health reads (it needs no mirror read); `read` runs only when that
 * string moved, because a read builds a whole snapshot of every repo. The baseline is read when the first socket connects.
 */
export const healthLiveSource = (path: string, read: () => Promise<PageHealth>, version: () => string): LiveSource => {
  let last: PageHealth | undefined
  let lastVersion: string | undefined
  return {
    path,
    async changes() {
      const seen = version()
      if (last !== undefined && seen === lastVersion) return []
      const next = await read()
      const previous = last
      last = next
      lastVersion = seen
      return previous === undefined || !healthChanged(previous, next) ? [] : [{ event: 'patched', data: { id: 'health', health: next } }]
    },
    async rebase() {
      const seen = version()
      last = await read()
      lastVersion = seen
    },
  }
}
