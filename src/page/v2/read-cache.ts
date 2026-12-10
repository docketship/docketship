// reqts/page-read-cache.md: the last answer of each /v2 page read, kept in memory and mirrored to localStorage, so a page that opens draws it at once and reads again in the background.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { browserNow } from '../../adapters/browser.js'
import { loadedBuildId } from '../live-reload.js'
import type { Read, ReadStatus } from './frame.js'
import { startVisiblePoll } from './visible-poll.js'

/** An answer younger than this is used as is; an older one is drawn and read again. */
export const FRESH_MS = 300_000
/** An entry whose JSON is longer than this stays in memory only. */
const MAX_ENTRY_CHARS = 1_000_000
const PREFIX = 'docketship:read:'
/** A stored entry older than this is deleted by the next write. */
const MAX_AGE_MS = 24 * 3_600_000
/** docketship#5462: a read that has not answered in this long is aborted and counts as failed. */
export const READ_TIMEOUT_MS = 15_000

interface Entry<T> {
  /** The build id of the page that wrote the entry (`null`: the page carried none). */
  build: string | null
  asOf: number
  data: T
}

const memory = new Map<string, Entry<unknown>>()

const pageBuild = (): string | null => (typeof document === 'undefined' ? null : loadedBuildId(document))

function disk(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function isEntry(value: unknown): value is Entry<unknown> {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return (v.build === null || typeof v.build === 'string') && typeof v.asOf === 'number' && 'data' in v
}

/** The cached answer for `key`, or `undefined`: memory first, then storage. An entry another build wrote, or one that does not parse, is dropped. */
export function readEntry<T>(key: string): { data: T; asOf: number } | undefined {
  const held = memory.get(key)
  if (held !== undefined) return { data: held.data as T, asOf: held.asOf }
  const store = disk()
  if (store === null) return undefined
  try {
    const text = store.getItem(PREFIX + key)
    if (text === null) return undefined
    const parsed: unknown = JSON.parse(text)
    if (!isEntry(parsed) || parsed.build !== pageBuild()) {
      store.removeItem(PREFIX + key)
      return undefined
    }
    memory.set(key, parsed)
    return { data: parsed.data as T, asOf: parsed.asOf }
  } catch {
    try {
      store.removeItem(PREFIX + key)
    } catch {
      // storage refuses removal too: the entry is ignored
    }
    return undefined
  }
}

/** Review of #5449: a sweep parses every stored entry, so it runs at most once a minute rather than on every write. */
const SWEEP_EVERY_MS = 60_000
let lastSweepAt = Number.NEGATIVE_INFINITY

/** Deletes the stored entries (all but `keep`) that another build wrote, that are older than 24 hours, or that do not parse; keys no read asks for again would pile up otherwise. */
function sweep(store: Storage, keep: string): void {
  try {
    const build = pageBuild()
    const cutoff = browserNow() - MAX_AGE_MS
    const doomed: string[] = []
    for (let i = 0; i < store.length; i++) {
      const name = store.key(i)
      if (name === null || !name.startsWith(PREFIX) || name === PREFIX + keep) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(store.getItem(name) ?? 'null')
      } catch {
        parsed = null
      }
      if (!isEntry(parsed) || parsed.build !== build || (parsed.asOf > 0 && parsed.asOf < cutoff)) doomed.push(name)
    }
    for (const name of doomed) {
      store.removeItem(name)
      memory.delete(name.slice(PREFIX.length))
    }
  } catch {
    // storage refuses: the old entries stay
  }
}

/** Keeps `data` as the answer for `key`. A storage write that throws, or an entry over 1 MB, leaves it in memory only. */
export function writeEntry<T>(key: string, data: T, asOf: number): void {
  const entry: Entry<T> = { build: pageBuild(), asOf, data }
  memory.set(key, entry)
  const store = disk()
  if (store === null) return
  const now = browserNow()
  if (now - lastSweepAt >= SWEEP_EVERY_MS) {
    lastSweepAt = now
    sweep(store, key)
  }
  try {
    const text = JSON.stringify(entry)
    if (text === undefined || text.length > MAX_ENTRY_CHARS) {
      store.removeItem(PREFIX + key)
      return
    }
    store.setItem(PREFIX + key, text)
  } catch {
    // quota or private mode: memory holds it
  }
}

/** Drops the entries whose key starts with one of `prefixes` (no argument: every entry), from memory and storage. With `staleOnly: true`, rewrites `asOf` to `0` instead of deleting `data`. */
export function forgetReads(prefixes?: readonly string[], { staleOnly = false }: { staleOnly?: boolean } = {}): void {
  if (!staleOnly && prefixes === undefined) lastSweepAt = Number.NEGATIVE_INFINITY
  const hit = (key: string): boolean => prefixes === undefined || prefixes.some((p) => key.startsWith(p))
  for (const [key, entry] of [...memory.entries()]) {
    if (!hit(key)) continue
    if (staleOnly) {
      if (entry.asOf !== 0) memory.set(key, { ...entry, asOf: 0 })
    } else {
      memory.delete(key)
    }
  }
  const store = disk()
  if (store === null) return
  try {
    const stored: string[] = []
    for (let i = 0; i < store.length; i++) {
      const name = store.key(i)
      if (name !== null && name.startsWith(PREFIX)) stored.push(name)
    }
    for (const name of stored) {
      if (!hit(name.slice(PREFIX.length))) continue
      if (!staleOnly) {
        store.removeItem(name)
        continue
      }
      const raw = store.getItem(name)
      if (raw === null) continue
      try {
        const parsed: unknown = JSON.parse(raw)
        if (isEntry(parsed) && parsed.asOf !== 0) store.setItem(name, JSON.stringify({ ...parsed, asOf: 0 }))
      } catch {
        // malformed entry is left for readEntry/sweep to drop
      }
    }
  } catch {
    // storage refuses: memory is already updated
  }
}

/**
 * reqts/picker-stable-layout.md: marks matching cached entries stale (`asOf = 0`) without deleting their `data`, so the next mount paints the last good answer at once
 * with `updating…` and revalidates in the background instead of flashing skeletons.
 */
export function markReadsStale(prefixes?: readonly string[]): void {
  forgetReads(prefixes, { staleOnly: true })
}

// What the page's status line says about the reads on screen: one record per mounted keyed read.
interface Activity {
  running: boolean
  /** Set while the read draws an answer older than its fresh window and the newest read failed. */
  staleAsOf: number | null
}
const activity = new Map<symbol, Activity>()
const listeners = new Set<() => void>()
const notify = (): void => listeners.forEach((l) => l())
let snapshot = ''

function summary(): { running: boolean; staleAsOf: number | null } {
  let running = false
  let staleAsOf: number | null = null
  for (const a of activity.values()) {
    running ||= a.running
    if (a.staleAsOf !== null && (staleAsOf === null || a.staleAsOf < staleAsOf)) staleAsOf = a.staleAsOf
  }
  return { running, staleAsOf }
}
function setActivity(id: symbol, next: Activity | null): void {
  if (next === null) activity.delete(id)
  else activity.set(id, next)
  const s = summary()
  const text = `${s.running}|${s.staleAsOf ?? ''}`
  if (text === snapshot) return
  snapshot = text
  notify()
}

/** `updating` while a background read runs; `staleAsOf` (epoch ms) when the page draws an answer older than its fresh window and the hub refused. */
export function useReadMarker(): { updating: boolean; staleAsOf: number | null } {
  const text = useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    () => snapshot,
    () => '',
  )
  const [running, stale] = text.split('|')
  return { updating: running === 'true', staleAsOf: stale === undefined || stale === '' ? null : Number(stale) }
}

export interface CachedRead<T> extends Read<T> {
  /** A read that started with an answer on screen is running. */
  updating: boolean
  /** docketship#5472: `data` answers the key the read had before (`keepPrevious`), and stays until the new key's read settles. */
  carried: boolean
  /** Reads again now; settles when the answer (or the refusal) has landed. */
  reload: () => Promise<void>
}

interface Held<T> {
  key: string | undefined
  data: T | null
  failed: boolean
  error: unknown
  asOf: Date | null
  /** `data` is the answer of an earlier key, drawn until this key's read settles (`keepPrevious`). */
  carried?: boolean
}

function seed<T>(key: string | undefined): Held<T> {
  const entry = key === undefined ? undefined : readEntry<T>(key)
  return { key, data: entry?.data ?? null, failed: false, error: null, asOf: entry === undefined ? null : new Date(entry.asOf) }
}

/**
 * A page read with a cache. With a `key`, the first render draws the cached answer; an answer younger than `freshMs` sends no read on open, an older one is read again in the
 * background. Every answer (open, poll, reload) replaces the cache entry. Without a `key` the read behaves as before: empty first, read on open, polled.
 * docketship#5472: with `keepPrevious`, a key change that finds no cached answer keeps the earlier key's answer on screen (`carried`, `updating`) until the new read settles; a failed read then clears it,
 * since it no longer answers what the page asks. Off by default: a page that switches a window or a range opts in.
 */
export function useCachedRead<T>(key: string | undefined, load: ((signal: AbortSignal) => Promise<T>) | undefined, { pollMs, freshMs = FRESH_MS, timeoutMs = READ_TIMEOUT_MS, keepPrevious = false }: { pollMs: number; freshMs?: number; timeoutMs?: number; keepPrevious?: boolean }): CachedRead<T> {
  const [state, setState] = useState<Held<T>>(() => seed<T>(key))
  const [updating, setUpdating] = useState(false)
  /** The held answer for `key`: the state when it answers `key`, else the cached one, else (`keepPrevious`) the earlier key's answer marked carried. */
  const heldFor = (before: Held<T>): Held<T> => {
    if (before.key === key) return before
    const next = seed<T>(key)
    return keepPrevious && next.data === null && before.data !== null ? { key, data: before.data, failed: false, error: null, asOf: before.asOf, carried: true } : next
  }
  const held = heldFor(state)
  const heldRef = useRef(held)
  heldRef.current = held
  const live = useRef(true)
  const loadRef = useRef(load)
  loadRef.current = load
  const keyRef = useRef(key)
  keyRef.current = key
  const started = useRef(0)
  const inFlight = useRef<AbortController | null>(null)
  const id = useRef(Symbol('read'))
  const read = useCallback((background: boolean): Promise<void> => {
    const at = loadRef.current
    if (at === undefined) return Promise.resolve()
    const seq = ++started.current
    const forKey = keyRef.current
    // A newer read replaces the one in flight: its request is aborted, and its answer is ignored by the `seq` check below.
    inFlight.current?.abort()
    const controller = new AbortController()
    inFlight.current = controller
    if (background) setUpdating(true)
    const settle = (): void => {
      if (live.current && seq === started.current) setUpdating(false)
    }
    let deadline: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => {
        controller.abort()
        reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)} s`))
      }, timeoutMs)
    })
    const answer = (async (): Promise<T> => at(controller.signal))()
    return Promise.race([answer, expired]).finally(() => {
      clearTimeout(deadline)
      if (inFlight.current === controller) inFlight.current = null
    }).then(
      (data) => {
        if (!live.current || seq !== started.current) return
        const now = browserNow()
        if (forKey !== undefined) writeEntry(forKey, data, now)
        setState({ key: forKey, data, failed: false, error: null, asOf: new Date(now) })
        settle()
      },
      (error: unknown) => {
        if (!live.current || seq !== started.current) return
        // A carried answer belonged to the earlier key: the failed read ends it, so the page shows the failure and not the wrong window's numbers.
        setState((before) => (before.carried === true ? { key: forKey, data: null, failed: true, error, asOf: null } : { ...(before.key === forKey ? before : seed<T>(forKey)), key: forKey, failed: true, error }))
        settle()
      },
    )
  }, [timeoutMs])
  useEffect(() => {
    live.current = true
    const entry = key === undefined ? undefined : readEntry<T>(key)
    setState(heldFor)
    const fresh = entry !== undefined && browserNow() - entry.asOf < freshMs
    if (!fresh) void read(entry !== undefined || heldRef.current.carried === true)
    const stop = pollMs > 0 ? startVisiblePoll(() => { void read(false) }, pollMs) : undefined
    return () => {
      live.current = false
      inFlight.current?.abort()
      stop?.()
    }
  }, [read, pollMs, load, key, freshMs])
  const staleAsOf = key !== undefined && held.failed && held.asOf !== null && browserNow() - held.asOf.getTime() >= freshMs ? held.asOf.getTime() : null
  useEffect(() => {
    const me = id.current
    if (key === undefined) return undefined
    setActivity(me, { running: updating, staleAsOf })
    return () => setActivity(me, null)
  }, [key, updating, staleAsOf])
  const reload = useCallback(() => read(true), [read])
  const status: ReadStatus = held.failed ? 'error' : held.data === null ? 'loading' : 'ok'
  return { data: held.data, failed: held.failed, status, error: held.failed ? held.error : null, asOf: held.asOf, reload, updating, carried: held.carried === true }
}
