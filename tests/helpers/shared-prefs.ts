// A bridge's view of the shared prefs (the `prefs` set and its `prefs:changes` log in the state store, src/state/shared-prefs.ts), kept as the oracle the hub tests
// read a hub write back through. The hub reads and writes the same records (packages/hub/src/settings-services.ts, row-writes.ts); no production code builds this view.
import { z } from 'zod'
import { DISABLED_REPOS_KEY, nextDisabledValue, parseDisabledRepos, type Prefs } from '../../src/state/prefs-store.js'
import { BLOCK_MS, fellBehindTrim, RELOAD_DELAY_MS, reloadWithBackoff } from '../../src/state/follow-log.js'
import { DROPPED_KEY, PREFS_LOG, PREFS_LOG_MAX_LEN, PREFS_SET } from '../../src/state/shared-prefs.js'
import { LOG_FROM_START, type StateStore } from '../../src/state/state-store.js'
import { errorMessage, toError } from '../../src/util/errors.js'
import { withDeadline } from './with-deadline.js'

/** How long one store call may take before it rejects. */
const CALL_MS = 5000

const RecordSchema = z.object({ value: z.string() })
const ChangeSchema = z.object({ key: z.string() })

/** One pref another bridge changed: the value this bridge held before and the value it holds now (undefined: not stored). */
interface PrefChange {
  key: string
  before: string | undefined
  after: string | undefined
}

export interface SharedPrefsDeps {
  store: StateStore
  /** This bridge's local prefs file: read once, to seed an empty store; never written in shared mode. */
  file: Pick<Prefs, 'all'>
  warn(message: string): void
  /** Called after a reload or a change from another bridge alters a pref; a local `set` or `delete` does not call it. */
  onChange?(changes: readonly PrefChange[]): void
  /** How long a read of `prefs:changes` waits for news; default 5000 ms. */
  waitMs?: number
  /** How long one store call may take before it counts as failed; default 5000 ms. */
  callMs?: number
  /** First wait before a reload after a failed read; doubles up to 30 s. Default 2000 ms. */
  reloadDelayMs?: number
}

export interface SharedPrefs extends Prefs {
  /** Resolves once the store holds the value; rejects with the store's error when the write fails, after the old local value came back. */
  set(key: string, value: string): Promise<void>
  /** Same as `set`, for the `repos:disabled` list. */
  setRepoEnabled(repo: string, enabled: boolean): Promise<void>
  /** Loads the store's prefs, seeding an empty store from the local file, and starts following `prefs:changes`. A store that fails the load leaves the file's prefs in place and the loop keeps retrying. */
  start(): Promise<void>
  /** Reloads every pref from the store now; rejects when the store fails. */
  refresh(): Promise<void>
  /** Resolves once every `set` and `delete` made so far has reached the store (a failed write has warned by then). */
  flush(): Promise<void>
  /** Stops following the store after waiting for pending writes. */
  stop(): Promise<void>
}

export function createSharedPrefs(deps: SharedPrefsDeps): SharedPrefs {
  const { store, file, warn } = deps
  const waitMs = deps.waitMs ?? BLOCK_MS
  const callMs = deps.callMs ?? CALL_MS
  const reloadDelayMs = deps.reloadDelayMs ?? RELOAD_DELAY_MS
  const entries = new Map<string, string>()
  /** Keys with a local write not yet in the store: a reload leaves them alone so it cannot undo the write. */
  const pending = new Map<string, number>()
  let chain: Promise<void> = Promise.resolve()
  let cursor = LOG_FROM_START
  let loaded = false
  let started = false
  let stopped = false

  const call = <T>(work: Promise<T>, what: string): Promise<T> => withDeadline(work, callMs, what)
  const emit = (changes: PrefChange[]): void => {
    if (started && changes.length > 0) deps.onChange?.(changes)
  }

  /** Writes a record or its removal, then names the key in `prefs:changes`, in order after every earlier write. The returned promise rejects when the write fails, after `restore` ran; a caller that ignores it sees only the warning. */
  const enqueue = (key: string, write: () => Promise<unknown>, restore: () => void): Promise<void> => {
    pending.set(key, (pending.get(key) ?? 0) + 1)
    let failure: Error | null = null
    const step = chain.then(async () => {
      try {
        await call(write(), `prefs write of ${key}`)
        await call(store.append(PREFS_LOG, { key }, PREFS_LOG_MAX_LEN), `${PREFS_LOG} append of ${key}`)
      } catch (err) {
        warn(`[prefs] writing ${key} to the shared store failed: ${errorMessage(err)}`)
        failure = toError(err)
        restore()
      } finally {
        const left = (pending.get(key) ?? 1) - 1
        if (left === 0) pending.delete(key)
        else pending.set(key, left)
      }
    })
    chain = step
    const done = step.then(() => {
      if (failure !== null) throw failure
    })
    done.catch(() => undefined)
    return done
  }

  /** Sets each of `keys` to the store's record for it (or removes it when the store has none), skipping keys with a local write in flight. */
  const apply = (keys: readonly string[], records: Record<string, unknown>): PrefChange[] => {
    const changes: PrefChange[] = []
    for (const key of keys) {
      if (key === DROPPED_KEY || pending.has(key)) continue
      const before = entries.get(key)
      let after: string | undefined
      if (key in records) {
        const parsed = RecordSchema.safeParse(records[key])
        if (!parsed.success) {
          warn(`[prefs] record ${key} skipped: ${parsed.error.message.slice(0, 200)}`)
          continue
        }
        after = parsed.data.value
      }
      if (after === before) continue
      if (after === undefined) entries.delete(key)
      else entries.set(key, after)
      changes.push({ key, before, after })
    }
    return changes
  }

  /** Reads the whole `prefs` set; an empty set is seeded from the local file. The cursor is taken before the read, so a change made during the read is replayed rather than lost. */
  const load = async (): Promise<PrefChange[]> => {
    const tip = (await call(store.lastCursor(PREFS_LOG), `${PREFS_LOG} cursor`)) ?? LOG_FROM_START
    let records = await call(store.getAllRecords(PREFS_SET), 'prefs load')
    if (Object.keys(records).length === 0) {
      const seed = Object.entries(file.all()).filter(([key]) => key !== DROPPED_KEY)
      if (seed.length > 0) {
        records = Object.fromEntries(seed.map(([key, value]) => [key, { value }]))
        await call(store.putRecords(PREFS_SET, records), 'prefs seed')
        for (const [key] of seed) await call(store.append(PREFS_LOG, { key }, PREFS_LOG_MAX_LEN), `${PREFS_LOG} append of ${key}`)
        warn(`[prefs] the shared store held no prefs; seeded ${seed.length} from this bridge's prefs file`)
      }
    }
    cursor = tip
    loaded = true
    return apply([...new Set([...entries.keys(), ...Object.keys(records)])], records)
  }

  /** Reloads everything, waiting `reloadDelayMs` first and doubling the wait (up to 30 s) after each failure, until a load succeeds or the prefs stop. */
  const reloadUntilLoaded = (): Promise<void> =>
    reloadWithBackoff({
      delayMs: reloadDelayMs,
      stopped: () => stopped,
      attempt: async () => emit(await load()),
      onFailure: (err, retryInMs) => warn(`[prefs] reload failed: ${errorMessage(err)}, retrying in ${retryInMs / 1000} s`),
    })

  const loop = async (): Promise<void> => {
    if (!loaded) await reloadUntilLoaded()
    while (!stopped) {
      try {
        const news = await store.readAfter(PREFS_LOG, cursor, { waitMs })
        if (stopped) return
        if (news.length > 0 && (await fellBehindTrim(store, PREFS_LOG, cursor, call))) {
          warn(`[prefs] ${PREFS_LOG} was trimmed past cursor ${cursor}, reloading`)
          emit(await load())
          continue
        }
        const keys = new Set<string>()
        for (const { cursor: next, entry } of news) {
          const parsed = ChangeSchema.safeParse(entry)
          if (parsed.success) keys.add(parsed.data.key)
          else warn(`[prefs] ${PREFS_LOG} entry ${next} skipped: ${parsed.error.message.slice(0, 200)}`)
          cursor = next
        }
        if (keys.size > 0) emit(apply([...keys], await call(store.getRecords(PREFS_SET, [...keys]), 'prefs read')))
      } catch (err) {
        if (stopped) return
        warn(`[prefs] ${PREFS_LOG} read failed: ${errorMessage(err)}, reloading in ${reloadDelayMs / 1000} s`)
        await reloadUntilLoaded()
      }
    }
  }

  const flush = async (): Promise<void> => {
    let last: Promise<void>
    do {
      last = chain
      await last
    } while (last !== chain)
  }

  const set = (key: string, value: string): Promise<void> => {
    if (key === DROPPED_KEY) return Promise.resolve()
    if (entries.get(key) === value && !pending.has(key)) return Promise.resolve()
    const before = entries.get(key)
    entries.set(key, value)
    // A failed write puts the old value back, unless a later write has already replaced this one.
    const restore = (): void => {
      if (entries.get(key) !== value) return
      if (before === undefined) entries.delete(key)
      else entries.set(key, before)
    }
    return enqueue(key, () => store.putRecords(PREFS_SET, { [key]: { value } }), restore)
  }

  const disabledRepos = (): string[] => parseDisabledRepos(entries.get(DISABLED_REPOS_KEY))

  return {
    all: () => Object.fromEntries(entries),
    set,
    delete(key) {
      const before = entries.get(key)
      if (before === undefined || !entries.delete(key)) return
      void enqueue(key, () => store.deleteRecords(PREFS_SET, [key]), () => {
        if (!entries.has(key)) entries.set(key, before)
      })
    },
    disabledRepos,
    isRepoEnabled: (repo) => !disabledRepos().includes(repo.toLowerCase()),
    setRepoEnabled: (repo, enabled) => set(DISABLED_REPOS_KEY, nextDisabledValue(entries.get(DISABLED_REPOS_KEY), repo, enabled)),
    async start() {
      try {
        await load()
      } catch (err) {
        warn(`[prefs] loading the shared store failed: ${errorMessage(err)}; using this bridge's prefs file until it answers`)
        for (const [key, value] of Object.entries(file.all())) if (key !== DROPPED_KEY) entries.set(key, value)
      }
      started = true
      void loop()
    },
    async refresh() {
      emit(await load())
    },
    flush,
    async stop() {
      stopped = true
      await flush()
    },
  }
}
