import { describe, expect, it, vi } from 'vitest'
import { acknowledge, loadAcks, type AckStorage } from '../../src/page/ack-store.js'
import { prefStorage } from '../../src/page/pref-storage.js'
import { loadNewCleared, loadNewClicked, saveNewCleared, saveNewClicked } from '../../src/page/new-clicked-store.js'
import { emptySeen, type SeenEntries, type SeenKind, type SeenSnapshot } from '../../src/page/seen-model.js'
import { memoryStorage } from '../helpers/memory-storage.js'

// #896: acks and new-markers persist per key through POST /api/rows/seen, so two tabs never erase each other's acks.

/** The bridge's `/api/rows/seen` as the routes behave: a post merges the keys it names, a null removes one. */
function fakeServer() {
  const record: SeenSnapshot = emptySeen()
  return {
    record,
    load: async (): Promise<SeenSnapshot> => structuredClone(record),
    save: async (kind: SeenKind, entries: Record<string, string | null>): Promise<void> => {
      for (const [key, value] of Object.entries(entries)) {
        if (value === null) delete record[kind][key]
        else record[kind][key] = value
      }
    },
  }
}

/** One tab: storage seeded once, every seen write sent to the server. */
function openTab(server: ReturnType<typeof fakeServer>, initial: Record<string, string> = {}) {
  const sent: Array<[SeenKind, Record<string, string | null>]> = []
  const put = vi.fn()
  const storage = prefStorage(initial, memoryStorage(), put, (kind, entries) => {
    sent.push([kind, entries])
    void server.save(kind, entries)
  })
  return { storage, sent, put }
}

/** A page load: fresh storage, then the `GET /api/rows/seen` answer applied. */
async function reload(server: ReturnType<typeof fakeServer>): Promise<AckStorage> {
  const tab = openTab(server)
  tab.storage.applySeen?.(await server.load())
  return tab.storage
}

describe('acks and new-markers over a shared server record', () => {
  it('two tabs ack different keys, and a reload of a third sees both', async () => {
    const server = fakeServer()
    const a = openTab(server)
    const b = openTab(server)

    acknowledge(a.storage, loadAcks(a.storage), '/p:S1', 'ready')
    acknowledge(b.storage, loadAcks(b.storage), '/p:S2', 'blocked')

    expect(await server.load()).toEqual({ ...emptySeen(), ack: { '/p:S1': 'ready', '/p:S2': 'blocked' } })
    expect(loadAcks(await reload(server))).toEqual(new Map([['/p:S1', 'ready'], ['/p:S2', 'blocked']]))
  })

  it('a tab that loaded before another tab acked keeps that ack after its own next ack', async () => {
    const server = fakeServer()
    const a = openTab(server)
    const b = openTab(server)
    const staleB = loadAcks(b.storage)

    acknowledge(a.storage, loadAcks(a.storage), '/p:S1', 'ready')
    acknowledge(b.storage, staleB, '/p:S2', 'ready')

    expect(Object.keys(server.record.ack).sort()).toEqual(['/p:S1', '/p:S2'])
  })

  it('sends only the changed key of a whole ack map', () => {
    const server = fakeServer()
    const tab = openTab(server, { 'picker:acks': JSON.stringify({ '/p:S1': 'ready', '/p:S2': 'ready' }) })

    acknowledge(tab.storage, loadAcks(tab.storage), '/p:S3', 'ready')
    acknowledge(tab.storage, loadAcks(tab.storage), '/p:S1', 'merged')

    expect(tab.sent).toEqual([['ack', { '/p:S3': 'ready' }], ['ack', { '/p:S1': 'merged' }]])
    expect(tab.put).not.toHaveBeenCalled()
  })

  it('two tabs mark different New rows, clear different rows, and a reload sees both', async () => {
    const server = fakeServer()
    const a = openTab(server)
    const b = openTab(server)

    saveNewClicked(a.storage, new Set(['x']))
    saveNewClicked(b.storage, new Set(['y']))
    saveNewCleared(a.storage, new Set(['x']))
    saveNewCleared(b.storage, new Set(['y']))

    const fresh = await reload(server)
    expect(loadNewClicked(fresh)).toEqual(new Set(['x', 'y']))
    expect(loadNewCleared(fresh)).toEqual(new Set(['x', 'y']))
  })

  it('a key dropped from the clicked set is sent as a null', () => {
    const server = fakeServer()
    const tab = openTab(server, { 'picker:newClicked': JSON.stringify(['x', 'y']) })
    saveNewClicked(tab.storage, new Set(['y']))
    expect(tab.sent).toEqual([['new-clicked', { x: null }]])
  })

  it('applySeen adds the server entries to the tab and sends nothing back', () => {
    const server = fakeServer()
    const tab = openTab(server, { 'picker:acks': JSON.stringify({ '/p:local': 'ready', '/p:both': 'ready' }) })
    const seen: SeenEntries = { '/p:remote': 'blocked', '/p:both': 'merged' }

    tab.storage.applySeen?.({ ...emptySeen(), ack: seen })

    expect(loadAcks(tab.storage)).toEqual(new Map([['/p:local', 'ready'], ['/p:both', 'merged'], ['/p:remote', 'blocked']]))
    expect(tab.sent).toEqual([])
    expect(tab.put).not.toHaveBeenCalled()
  })
})
