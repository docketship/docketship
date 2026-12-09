// docketship#2877: a launch counts toward its machine's load for 3 minutes, so a burst of Starts does not all go to the machine that was idle at the first one.
import { describe, expect, it } from 'vitest'
import { PENDING_START_MS, createPendingStarts } from '../../../packages/hub/src/pending-starts.ts'

describe('pending starts', () => {
  it('holds each launch for 3 minutes, per machine, and then drops it', () => {
    let now = 1_000_000
    const pending = createPendingStarts(() => now)
    expect(PENDING_START_MS).toBe(180_000)
    pending.record('venus')
    pending.record('venus')
    pending.record('beta')
    expect(pending.count('venus')).toBe(2)
    expect(pending.count('beta')).toBe(1)
    now += PENDING_START_MS - 1
    expect(pending.count('venus')).toBe(2)
    now += 1
    expect(pending.count('venus')).toBe(0)
    expect(pending.count('beta')).toBe(0)
  })

  it('matches a machine id without regard to case', () => {
    const pending = createPendingStarts(() => 5)
    pending.record('Venus')
    expect(pending.count('venus')).toBe(1)
  })
})
