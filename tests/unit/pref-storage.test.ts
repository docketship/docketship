import { describe, expect, it, vi } from 'vitest'
import { prefStorage } from '../../src/page/pref-storage.js'
import { memoryStorage } from '../helpers/memory-storage.js'

describe('prefStorage (PICKER-54)', () => {
  it('seeds getItem from initial, writes through to the mirror, and calls put on every setItem', () => {
    const mirror = memoryStorage()
    const put = vi.fn()
    const storage = prefStorage({ 'picker.groupBy': 'epic' }, mirror, put)

    expect(storage.getItem('picker.groupBy')).toBe('epic')

    storage.setItem('picker.groupBy', 'state')

    expect(storage.getItem('picker.groupBy')).toBe('state')
    expect(mirror.getItem('picker.groupBy')).toBe('state')
    expect(put).toHaveBeenCalledWith('picker.groupBy', 'state')
  })

  it('getItem falls back to null for a key not in initial', () => {
    const storage = prefStorage({}, memoryStorage(), vi.fn())
    expect(storage.getItem('missing')).toBeNull()
  })

  it('skips the mirror write and put call when setItem repeats the already-stored value', () => {
    const mirror = memoryStorage()
    const mirrorSetItem = vi.spyOn(mirror, 'setItem')
    const put = vi.fn()
    const storage = prefStorage({ 'picker.groupBy': 'state' }, mirror, put)

    storage.setItem('picker.groupBy', 'state')

    expect(mirrorSetItem).not.toHaveBeenCalled()
    expect(put).not.toHaveBeenCalled()

    storage.setItem('picker.groupBy', 'epic')

    expect(mirrorSetItem).toHaveBeenCalledWith('picker.groupBy', 'epic')
    expect(put).toHaveBeenCalledWith('picker.groupBy', 'epic')
  })
})

describe('prefStorage seen keys (#896)', () => {
  it('sends the three seen keys to the seen sink and never to put', () => {
    const put = vi.fn()
    const seen = vi.fn()
    const storage = prefStorage({}, memoryStorage(), put, seen)

    storage.setItem('picker:acks', JSON.stringify({ a: 'ready' }))
    storage.setItem('picker:newClicked', JSON.stringify(['n']))
    storage.setItem('picker:newCleared', JSON.stringify(['c']))
    storage.setItem('picker.groupBy', 'epic')

    expect(seen.mock.calls).toEqual([['ack', { a: 'ready' }], ['new-clicked', { n: '1' }], ['new-cleared', { c: '1' }]])
    expect(put.mock.calls).toEqual([['picker.groupBy', 'epic']])
  })

  it('still mirrors a seen key into the local storage', () => {
    const mirror = memoryStorage()
    const storage = prefStorage({}, mirror, vi.fn(), vi.fn())
    storage.setItem('picker:acks', JSON.stringify({ a: 'ready' }))
    expect(mirror.getItem('picker:acks')).toBe(JSON.stringify({ a: 'ready' }))
  })
})
