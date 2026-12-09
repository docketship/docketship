// #2644: the watch wakes the live feed when the viewer or an epic prefix differs from the last read, and never on the first read or on a read that throws.
import { describe, expect, it } from 'vitest'
import type { Viewer } from '../../src/core/addressee.js'
import { createLiveInputsWatch } from '../../packages/hub/src/live-inputs.ts'

const setup = (state: { viewer: Viewer | null | 'throw'; prefixes: Map<number, string> | undefined }) => {
  const calls = { wakes: 0, errors: 0 }
  const watch = createLiveInputsWatch({
    viewer: () => {
      if (state.viewer === 'throw') throw new Error('gh failed')
      return state.viewer
    },
    epicPrefixes: () => state.prefixes,
    repos: () => ['acme/app'],
    wake: () => void (calls.wakes += 1),
    onError: () => void (calls.errors += 1),
  })
  return { watch, calls }
}

describe('the live inputs watch (#2644)', () => {
  it('wakes on a changed viewer and on a changed prefix, and on neither the baseline nor an unchanged read', async () => {
    const state: { viewer: Viewer | null | 'throw'; prefixes: Map<number, string> | undefined } = { viewer: { login: 'a', role: 'member' }, prefixes: undefined }
    const { watch, calls } = setup(state)
    await watch.check()
    await watch.check()
    expect(calls.wakes).toBe(0)
    state.viewer = { login: 'b', role: 'maintainer' }
    await watch.check()
    expect(calls.wakes).toBe(1)
    state.prefixes = new Map([[1, 'WID']])
    await watch.check()
    expect(calls.wakes).toBe(2)
    await watch.check()
    expect(calls.wakes).toBe(2)
  })

  it('reports a read that throws, wakes nothing, and keeps the baseline for the next read', async () => {
    const state: { viewer: Viewer | null | 'throw'; prefixes: Map<number, string> | undefined } = { viewer: { login: 'a', role: 'member' }, prefixes: undefined }
    const { watch, calls } = setup(state)
    await watch.check()
    state.viewer = 'throw'
    await watch.check()
    expect(calls).toEqual({ wakes: 0, errors: 1 })
    state.viewer = { login: 'a', role: 'member' }
    await watch.check()
    expect(calls.wakes).toBe(0)
    state.viewer = { login: 'b', role: 'member' }
    await watch.check()
    expect(calls.wakes).toBe(1)
  })
})
