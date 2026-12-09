// docketship#2762: the held read behind the page's slow reads. A cold read waits once, a stale read answers at once and loads behind it, and a failed load keeps the held value.
import { describe, expect, it } from 'vitest'
import { createHeldRead } from '../../packages/hub/src/held-read.ts'

const rig = () => {
  const clock = { at: 0 }
  const source = { calls: 0, value: 'a', fail: false }
  const read = createHeldRead(async () => {
    source.calls += 1
    await Promise.resolve()
    if (source.fail) throw new Error('down')
    return source.value
  }, { ttlMs: 100, now: () => clock.at })
  return { clock, source, read }
}
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5))

describe('createHeldRead', () => {
  it('loads once for concurrent cold reads and holds the value inside the ttl', async () => {
    const { source, read } = rig()
    expect(await Promise.all([read.read(), read.read()])).toEqual(['a', 'a'])
    expect(await read.read()).toBe('a')
    expect(source.calls).toBe(1)
  })

  it('answers a stale read with the held value and shows the new one on the next read', async () => {
    const { clock, source, read } = rig()
    await read.read()
    source.value = 'b'
    clock.at = 150
    expect(await read.read()).toBe('a')
    await settle()
    expect(await read.read()).toBe('b')
    expect(source.calls).toBe(2)
  })

  it('keeps the held value when a background load fails and waits a full ttl before the next try', async () => {
    const { clock, source, read } = rig()
    await read.read()
    source.fail = true
    clock.at = 150
    expect(await read.read()).toBe('a')
    await settle()
    expect(await read.read()).toBe('a')
    expect(source.calls).toBe(2)
    clock.at = 260
    await read.read()
    await settle()
    expect(source.calls).toBe(3)
  })

  it('rejects a cold read that fails and loads again on the next read', async () => {
    const { source, read } = rig()
    source.fail = true
    await expect(read.read()).rejects.toThrow('down')
    source.fail = false
    expect(await read.read()).toBe('a')
  })

  it('refresh loads after the running load, so a write made meanwhile shows', async () => {
    const { source, read } = rig()
    await read.read()
    source.value = 'c'
    expect(await read.refresh()).toBe('c')
    expect(await read.read()).toBe('c')
  })
})
