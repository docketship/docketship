// docketship#2744: the code a failed launch records. An agent older than the T3Error fix answered "no T3 is running on this machine" as `internal`, which the hub never retries.
import { describe, expect, it } from 'vitest'
import { failureCodeOf } from '../../../packages/hub/src/row-launch-verbs.ts'

describe('failureCodeOf', () => {
  it('records t3-unreachable for the message an older agent sends when no T3 runs on its machine', () => {
    expect(failureCodeOf(new Error('no T3 is running on this machine (no live ~/.t3/userdata/server-runtime.json)'))).toBe('t3-unreachable')
  })

  it('records internal for any other plain error', () => {
    expect(failureCodeOf(new Error('the bridge ran into something else'))).toBe('internal')
  })
})
