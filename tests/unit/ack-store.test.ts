import { describe, expect, it } from 'vitest'
import { acknowledge, baselineProject, loadAcks } from '../../src/page/ack-store.js'
import { memoryStorage } from '../helpers/memory-storage.js'

describe('ack-store', () => {
  it('loads an empty map when nothing is stored', () => {
    expect(loadAcks(memoryStorage())).toEqual(new Map())
  })

  it('round-trips an acknowledgement through the same storage', () => {
    const storage = memoryStorage()
    acknowledge(storage, loadAcks(storage), '/p:S1', 'ready')
    expect(loadAcks(storage)).toEqual(new Map([['/p:S1', 'ready']]))
  })

  it('survives malformed stored JSON by returning an empty map', () => {
    const storage = memoryStorage()
    storage.setItem('picker:acks', '{not json')
    expect(loadAcks(storage)).toEqual(new Map())
  })

  it('baselines a never-seen project silently, once', () => {
    const storage = memoryStorage()
    const first = baselineProject(storage, loadAcks(storage), '/p', [['/p:A', 'ready']])
    expect(first).toEqual(new Map([['/p:A', 'ready']]))
    const second = baselineProject(storage, loadAcks(storage), '/p', [['/p:A', 'ready'], ['/p:B', 'ready']])
    expect(second).toEqual(new Map([['/p:A', 'ready']]))
    expect(loadAcks(storage)).toEqual(new Map([['/p:A', 'ready']]))
  })

  it('baselines an empty project too, so its first later option counts as new', () => {
    const storage = memoryStorage()
    baselineProject(storage, loadAcks(storage), '/p', [])
    expect(baselineProject(storage, loadAcks(storage), '/p', [['/p:B', 'ready']])).toEqual(new Map())
  })
})
