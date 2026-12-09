// docketship#5163 (reqts/home-hierarchy.md, "States"): the /v2 home's polled read of every repo's order. A repo whose read fails keeps its last view; a repo never
// read is named, so no panel prints an empty line for work it has not seen.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { browserNow } from '../../adapters/browser.js'
import type { OrderView, PriorityApi } from '../priority-types.js'
import type { Read } from './frame.js'
import { FRESH_MS, readEntry, writeEntry } from './read-cache.js'
import { startVisiblePoll } from './visible-poll.js'

/** docketship#5465: `failed` is also true when nothing was read (the repo list failed, or every repo's order did), with `error` naming why and `reload` reading again now, so the panels show an inline error and Retry, as `Panel` does for a `useRead`. */
export interface OrdersRead extends Omit<Read<Record<string, OrderView>>, 'status'> {
  /** The repos the order service listed; empty before the first list. */
  repos: readonly string[]
  /** Listed repos that have never been read. */
  unread: readonly string[]
  /** True once the repo list has been read. */
  listed: boolean
  /** True while the newest read of the repo list failed. */
  listFailed: boolean
}

interface Held {
  listed: boolean
  repos: readonly string[]
  views: Readonly<Record<string, { view: OrderView; at: Date; failed: boolean }>>
  listFailed: boolean
  /** Why the newest read failed: the repo list's error, else the first order's when no order was read. */
  error: unknown
}

const NOTHING: Held = { listed: false, repos: [], views: {}, listFailed: false, error: null }

/** reqts/page-read-cache.md: the cache key of the orders the home last read, and its stored form (a view's time as epoch milliseconds). */
const ORDERS_KEY = 'orders'
interface StoredOrders { repos: readonly string[]; views: Readonly<Record<string, { view: OrderView; at: number }>> }

/** The order views of the last read, for a page that reads the same orders. `null` for a repo whose read failed is left out. */
export function readStoredOrders(): { repos: readonly string[]; views: Readonly<Record<string, OrderView>>; asOf: number } | undefined {
  const entry = readEntry<StoredOrders>(ORDERS_KEY)
  return entry === undefined ? undefined : { repos: entry.data.repos, views: Object.fromEntries(Object.entries(entry.data.views).map(([repo, kept]) => [repo, kept.view])), asOf: entry.asOf }
}

/** Keeps the views a read answered; a repo that failed keeps its cached view. */
export function storeOrders(repos: readonly string[], answered: Readonly<Record<string, OrderView>>, at: number): void {
  const older = readEntry<StoredOrders>(ORDERS_KEY)?.data.views ?? {}
  const views: Record<string, { view: OrderView; at: number }> = Object.fromEntries(Object.entries(older).filter(([repo]) => repos.includes(repo)))
  for (const [repo, view] of Object.entries(answered)) views[repo] = { view, at }
  writeEntry<StoredOrders>(ORDERS_KEY, { repos, views }, at)
}

function heldFromCache(): { held: Held; asOf: number } | undefined {
  const entry = readEntry<StoredOrders>(ORDERS_KEY)
  if (entry === undefined) return undefined
  const views = Object.fromEntries(Object.entries(entry.data.views).map(([repo, kept]) => [repo, { view: kept.view, at: new Date(kept.at), failed: false }]))
  return { held: { listed: true, repos: entry.data.repos, views, listFailed: false, error: null }, asOf: entry.asOf }
}

/** `inView` is the page's repo filter: only a repo in view makes the read old. */
export function useOrders(priority: PriorityApi, pollMs: number, inView: (repo: string) => boolean): OrdersRead {
  const [held, setHeld] = useState<Held>(() => heldFromCache()?.held ?? NOTHING)
  // The newest read wins: a poll that started before a reload cannot put its older answer over the newer one.
  const started = useRef(0)
  const pollNow = useRef<() => void>(() => undefined)
  useEffect(() => {
    let live = true
    const read = async (seq: number): Promise<void> => {
      const repos = await priority.repos()
      let firstError: unknown = null
      const answers = await Promise.all(repos.map(async (repo) => [repo, await priority.load(repo).catch((error: unknown) => { firstError ??= error; return null })] as const))
      if (!live || seq !== started.current) return
      const at = new Date(browserNow())
      storeOrders(repos, Object.fromEntries(answers.flatMap(([repo, view]) => (view === null ? [] : [[repo, view] as const]))), at.getTime())
      setHeld((before) => ({
        listed: true,
        repos,
        views: Object.fromEntries(answers.flatMap(([repo, view]) => {
          const last = before.views[repo]
          const kept = view !== null ? { view, at, failed: false } : last === undefined ? undefined : { ...last, failed: true }
          return kept === undefined ? [] : [[repo, kept] as const]
        })),
        listFailed: false,
        error: firstError,
      }))
    }
    const poll = (): void => {
      const seq = ++started.current
      void read(seq).catch((error: unknown) => { if (live && seq === started.current) setHeld((before) => ({ ...before, listFailed: true, error })) })
    }
    pollNow.current = poll
    const cached = heldFromCache()
    if (cached === undefined || browserNow() - cached.asOf >= FRESH_MS) poll()
    const stop = startVisiblePoll(poll, pollMs)
    return () => {
      live = false
      stop()
    }
  }, [priority, pollMs])
  const reload = useCallback((): void => pollNow.current(), [])
  const any = held.listed && (Object.keys(held.views).length > 0 || held.repos.length === 0)
  const old = Object.entries(held.views).filter(([repo, kept]) => inView(repo) && (held.listFailed || kept.failed))
  // One object per read, so a reader's memo holds between polls.
  const data = useMemo(() => Object.fromEntries(Object.entries(held.views).map(([repo, kept]) => [repo, kept.view])), [held.views])
  return {
    data: any ? data : null,
    failed: old.length > 0 || held.listFailed || (held.listed && !any),
    error: held.error,
    reload,
    asOf: old.reduce<Date | null>((oldest, [, kept]) => (oldest === null || kept.at < oldest ? kept.at : oldest), null),
    listFailed: held.listFailed,
    repos: held.repos,
    unread: held.repos.filter((repo) => held.views[repo] === undefined),
    listed: held.listed,
  }
}
