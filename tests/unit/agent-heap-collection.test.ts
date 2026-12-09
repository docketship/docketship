// docketship#4121: after each full read the live agent asks V8 for a last-resort collection, which compacts old space and returns the freed pages. A plain `gc()` left
// them resident: on a replica with about 5,800 threads, RSS after the collection read 197 MB with `gc()` and 141 MB with the last-resort one.
import { describe, expect, it, vi } from 'vitest'
import { heapCollectionOption } from '../../packages/agent/src/t3-live.js'

describe('the collection the live agent runs after a full read (#4121)', () => {
  it('asks V8 for a synchronous last-resort major collection each time the reader calls it', () => {
    const gc = vi.fn()
    const option = heapCollectionOption(gc as unknown as NonNullable<typeof globalThis.gc>)
    expect(gc).not.toHaveBeenCalled()
    option.collectGarbage?.()
    expect(gc.mock.calls).toEqual([[{ type: 'major', execution: 'sync', flavor: 'last-resort' }]])
  })

  it('collects nothing without --expose-gc', () => {
    expect(heapCollectionOption(undefined)).toEqual({})
  })
})
