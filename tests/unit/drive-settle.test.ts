// docketship#2879: `drive click` read the page once, 800 ms after the press. Under suite load the hub's launch took longer, so the `after` snapshot still showed the row in `you:ready`.
// `readAfterPress` polls until the clicked row's entry differs from the `before` read; a fake page drives it here, with no Chromium and no real sleep.
import { describe, expect, it } from 'vitest'
import type { DriveRow, DriveSnapshot } from '../../src/sandbox/drive-snapshot.js'
import { readAfterPress } from '../../src/sandbox/drive-settle.js'

const KEY = 'story:acme/widgets#5'
const row = (section: string, key = KEY): DriveRow => ({ key, id: '#5', title: 'Five', state: 'Ready', section, actions: [{ op: 'start', text: 'Start', disabled: false }] })
const snap = (...rows: DriveRow[]): DriveSnapshot => ({ url: 'http://hub/', rows, banners: [] }) as DriveSnapshot

/** A page that reads `frames` in order, then repeats the last one. */
const fakePage = (frames: DriveSnapshot[]) => {
  let reads = 0
  const sleeps: number[] = []
  return {
    reads: () => reads,
    sleeps,
    read: async () => frames[Math.min(reads++, frames.length - 1)] as DriveSnapshot,
    sleep: async (ms: number) => void sleeps.push(ms),
  }
}

describe('drive click: readAfterPress (#2879)', () => {
  const before = snap(row('you:ready'))

  it('keeps polling while the clicked row still reads as before, and returns the first read where its section moved', async () => {
    const page = fakePage([snap(row('you:ready')), snap(row('you:ready')), snap(row('you:ready')), snap(row('them:running'))])
    const after = await readAfterPress({ read: page.read, sleep: page.sleep, before, rowKey: KEY })
    expect(after.rows[0]?.section).toBe('them:running')
    expect(page.reads()).toBe(4)
  })

  it('ignores a change to another row or a banner: only the clicked row ends the wait', async () => {
    const other = row('you:ready', 'story:acme/widgets#9')
    const page = fakePage([snap(row('you:ready'), other), { ...snap(row('you:ready')), banners: [{ kind: 'unreachable', text: 'Beta', title: '' }] } as DriveSnapshot, snap(row('them:running'))])
    const after = await readAfterPress({ read: page.read, sleep: page.sleep, before, rowKey: KEY })
    expect(after.rows.find((r) => r.key === KEY)?.section).toBe('them:running')
  })

  it('returns the clicked row gone from the page as a change', async () => {
    const page = fakePage([snap(row('you:ready')), snap()])
    const after = await readAfterPress({ read: page.read, sleep: page.sleep, before, rowKey: KEY })
    expect(after.rows).toEqual([])
  })

  it('gives up after maxPolls reads and returns the last read when nothing changes (an action with no visible effect)', async () => {
    const page = fakePage([snap(row('you:ready'))])
    const after = await readAfterPress({ read: page.read, sleep: page.sleep, before, rowKey: KEY, maxPolls: 5, pollMs: 50 })
    expect(after.rows[0]?.section).toBe('you:ready')
    expect(page.reads()).toBe(5)
    expect(page.sleeps).toEqual([50, 50, 50, 50, 50])
  })
})

describe('drive click: readAfterPress reloads a page the hub does not push to (#2879)', () => {
  const before = snap(row('you:ready'))

  it('calls refresh once the row has read unchanged for refreshAfter polls, and the read after the refresh shows the move', async () => {
    let refreshed = 0
    let reads = 0
    const after = await readAfterPress({
      // The open page never gets the hub's event; only a reload shows the row moved.
      read: async () => (refreshed > 0 ? snap(row('nothing:working')) : (reads++, snap(row('you:ready')))),
      sleep: async () => undefined,
      refresh: async () => void refreshed++,
      refreshAfter: 3,
      before,
      rowKey: KEY,
    })
    expect(after.rows[0]?.section).toBe('nothing:working')
    expect(reads).toBe(3)
    expect(refreshed).toBe(1)
  })

  it('does not refresh when the row moved on its own before refreshAfter polls', async () => {
    const page = fakePage([snap(row('you:ready')), snap(row('nothing:working'))])
    let refreshed = 0
    await readAfterPress({ read: page.read, sleep: page.sleep, refresh: async () => void refreshed++, refreshAfter: 3, before, rowKey: KEY })
    expect(refreshed).toBe(0)
  })
})
