import { describe, expect, it, vi } from 'vitest'
import { activeTimeout } from '../../src/t3/active-timeout.js'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Blocks the event loop the way a row derive does. */
function block(ms: number): void {
  const stop = Date.now() + ms
  while (Date.now() < stop) {
    /* spin */
  }
}

describe('activeTimeout', () => {
  it('fires after the limit of running time with the wall-clock elapsed time', async () => {
    const fired = vi.fn()
    activeTimeout(150, fired, 20)
    await sleep(400)
    expect(fired).toHaveBeenCalledTimes(1)
    expect(fired.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(150)
  })

  it('does not count a stretch where the event loop was blocked', async () => {
    const fired = vi.fn()
    activeTimeout(300, fired, 20)
    block(600)
    await sleep(100)
    expect(fired).not.toHaveBeenCalled()
    await sleep(500)
    expect(fired).toHaveBeenCalledTimes(1)
  })

  it('leaves most of a short limit for running time after a stall longer than the limit (#2063)', async () => {
    // A 100 ms default tick left a 200 ms limit one tick (100 ms) of budget after the stall, which a loaded machine spends descheduled.
    const fired = vi.fn()
    activeTimeout(200, fired)
    block(300)
    await sleep(120)
    expect(fired).not.toHaveBeenCalled()
  })

  it('never fires once cancelled', async () => {
    const fired = vi.fn()
    activeTimeout(50, fired, 10).cancel()
    await sleep(200)
    expect(fired).not.toHaveBeenCalled()
  })
})
