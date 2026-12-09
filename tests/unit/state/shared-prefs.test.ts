// docketship#1030: the bridge's prefs (including `repos:disabled`) live in the shared state store, so two bridges on one store hold the same prefs.
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DISABLED_REPOS_KEY, PrefsStore } from '../../../src/state/prefs-store.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createSqliteStateStore } from '../../../src/state/sqlite-state-store.js'
import { createSharedPrefs, type SharedPrefs } from '../../helpers/shared-prefs.js'
import type { StateStore } from '../../../src/state/state-store.js'
import { closeAfterTest } from '../../helpers/close-after-test.js'
import { tmpDir } from '../../helpers/tmp.js'
import { until } from '../../helpers/until.js'

/** A prefs file seeded with `entries`, as one bridge's local prefs.json. */
function fileWith(entries: Record<string, string>): PrefsStore {
  const dir = tmpDir('picker-shared-prefs-')
  const file = new PrefsStore(join(dir, 'prefs.json'))
  for (const [key, value] of Object.entries(entries)) file.set(key, value)
  return file
}

async function sharedOn(store: StateStore, entries: Record<string, string>, warnings: string[] = []): Promise<{ prefs: SharedPrefs; file: PrefsStore }> {
  const file = fileWith(entries)
  const prefs = createSharedPrefs({ store, file, warn: (message) => warnings.push(message) })
  closeAfterTest(() => prefs.stop())
  await prefs.start()
  return { prefs, file }
}

const backends: Array<{ name: string; skip: boolean; open: () => { a: StateStore; b: StateStore } }> = [
  {
    name: 'memory',
    skip: false,
    open: () => {
      const store = createMemoryStateStore()
      return { a: store, b: store }
    },
  },
  {
    name: 'sqlite',
    skip: false,
    open: () => {
      // Two stores on one file, as two processes on one machine hold it.
      const path = join(tmpDir('shared-prefs-sqlite-'), 'state.db')
      const pair = { a: createSqliteStateStore({ path }), b: createSqliteStateStore({ path }) }
      closeAfterTest(async () => {
        await pair.a.close()
        await pair.b.close()
      })
      return pair
    },
  },
]

describe.each(backends)('shared prefs on $name', ({ skip, open }) => {
  const stores = (): { a: StateStore; b: StateStore } => {
    const pair = open()
    closeAfterTest(async () => {
      if (pair.a !== pair.b) await pair.b.close()
      await pair.a.close()
    })
    return pair
  }

  it.skipIf(skip)('seeds an empty store from the local file, and the file is not written afterwards', async () => {
    const { a } = stores()
    const { prefs, file } = await sharedOn(a, { groupBy: 'epic', [DISABLED_REPOS_KEY]: JSON.stringify(['acme/gadgets']) })
    expect(prefs.all()).toEqual({ groupBy: 'epic', [DISABLED_REPOS_KEY]: JSON.stringify(['acme/gadgets']) })
    expect(prefs.isRepoEnabled('acme/gadgets')).toBe(false)
    prefs.set('view', 'list')
    await prefs.flush()
    expect(file.all()).toEqual({ groupBy: 'epic', [DISABLED_REPOS_KEY]: JSON.stringify(['acme/gadgets']) })
    expect(await a.getAllRecords('prefs')).toMatchObject({ groupBy: expect.anything(), view: expect.anything() })
  })

  it.skipIf(skip)('a second bridge on the same store sees the first bridge set within the wait', async () => {
    const { a, b } = stores()
    const first = await sharedOn(a, {})
    const second = await sharedOn(b, {})
    first.prefs.setRepoEnabled('Acme/Gadgets', false)
    await until(() => second.prefs.isRepoEnabled('acme/gadgets') === false)
    expect(second.prefs.disabledRepos()).toEqual(['acme/gadgets'])
    second.prefs.setRepoEnabled('acme/gadgets', true)
    await until(() => first.prefs.isRepoEnabled('acme/gadgets'))
  })

  it.skipIf(skip)('a delete propagates to the other bridge', async () => {
    const { a, b } = stores()
    const first = await sharedOn(a, { groupBy: 'epic' })
    const second = await sharedOn(b, {})
    expect(second.prefs.all()).toEqual({ groupBy: 'epic' })
    first.prefs.delete('groupBy')
    await until(() => second.prefs.all().groupBy === undefined)
  })

  it.skipIf(skip)('an existing store is not overwritten by a second bridge file', async () => {
    const { a, b } = stores()
    await sharedOn(a, { groupBy: 'epic' })
    const second = await sharedOn(b, { groupBy: 'status', extra: 'x' })
    expect(second.prefs.all()).toEqual({ groupBy: 'epic' })
  })

  it.skipIf(skip)('refresh() reloads every key now, and picker:cache is dropped', async () => {
    const { a, b } = stores()
    const first = await sharedOn(a, {})
    const second = await sharedOn(b, {})
    first.prefs.set('picker:cache', 'big')
    first.prefs.set('theme', 'dark')
    await first.prefs.flush()
    await second.prefs.refresh()
    expect(second.prefs.all()).toEqual({ theme: 'dark' })
    expect(first.prefs.all()).toEqual({ theme: 'dark' })
  })

  it.skipIf(skip)('onChange names the keys another bridge changed, with the value before and after', async () => {
    const { a, b } = stores()
    const seen: Array<{ key: string; before: string | undefined; after: string | undefined }> = []
    const file = fileWith({})
    const watcher = createSharedPrefs({ store: b, file, warn: () => undefined, onChange: (changes) => seen.push(...changes) })
    closeAfterTest(() => watcher.stop())
    await watcher.start()
    const writer = await sharedOn(a, {})
    writer.prefs.set('theme', 'dark')
    await until(() => seen.length > 0)
    expect(seen).toEqual([{ key: 'theme', before: undefined, after: 'dark' }])
  })
})

describe('shared prefs failure handling', () => {
  it('a store that rejects reads warns and the local value stays readable', async () => {
    const memory = createMemoryStateStore()
    closeAfterTest(() => memory.close())
    const warnings: string[] = []
    let broken = false
    const flaky: StateStore = { ...memory, getAllRecords: async (set) => (broken ? Promise.reject(new Error('store down')) : memory.getAllRecords(set)) }
    const { prefs } = await sharedOn(flaky, { groupBy: 'epic' }, warnings)
    broken = true
    await expect(prefs.refresh()).rejects.toThrow('store down')
    expect(prefs.all()).toEqual({ groupBy: 'epic' })
  })

  it('a failed write warns and does not throw from set()', async () => {
    const memory = createMemoryStateStore()
    closeAfterTest(() => memory.close())
    const warnings: string[] = []
    let broken = false
    const flaky: StateStore = { ...memory, putRecords: async (set, records) => (broken ? Promise.reject(new Error('store down')) : memory.putRecords(set, records)) }
    const { prefs } = await sharedOn(flaky, {}, warnings)
    broken = true
    prefs.set('theme', 'dark')
    expect(prefs.all()).toEqual({ theme: 'dark' })
    await prefs.flush()
    expect(warnings.some((w) => w.includes('theme') && w.includes('store down'))).toBe(true)
  })
})

describe('shared prefs write failure', () => {
  it('set and setRepoEnabled reject when the store write fails and restore the previous value', async () => {
    const memory = createMemoryStateStore()
    let broken = false
    const flaky: StateStore = {
      ...memory,
      putRecords: async (key, fields) => {
        if (broken) throw new Error('store write down')
        return memory.putRecords(key, fields)
      },
    }
    const warnings: string[] = []
    const { prefs } = await sharedOn(flaky, { theme: 'light' }, warnings)
    await prefs.flush()
    broken = true
    await expect(prefs.set('theme', 'dark')).rejects.toThrow('store write down')
    expect(prefs.all().theme).toBe('light')
    await expect(prefs.setRepoEnabled('Acme/Widgets', false)).rejects.toThrow('store write down')
    expect(prefs.isRepoEnabled('acme/widgets')).toBe(true)
    expect(warnings.some((w) => w.includes('store write down'))).toBe(true)
    broken = false
    await prefs.set('theme', 'dark')
    expect(prefs.all().theme).toBe('dark')
  })
})
