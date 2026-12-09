import { describe, expect, it } from 'vitest'
import { isCheckBack } from '../../../src/core/check-back.js'
import { summarizeScheduledTask } from '../../../src/t3/rpc.js'

// docketship#4458: `scheduledTasks.list` returns each task with `createdBy` and a `schedule` object; the summary keeps the two the delete rule reads.
describe('summarizeScheduledTask', () => {
  it('keeps the creator and the schedule type of an RPC task', () => {
    expect(summarizeScheduledTask({ id: 'a', title: 't', threadId: 'thr', createdBy: 'agent', schedule: { type: 'webhook' } })).toEqual({ id: 'a', title: 't', threadId: 'thr', createdBy: 'agent', scheduleType: 'webhook' })
  })

  it('leaves both out when T3 sends neither', () => {
    expect(summarizeScheduledTask({ id: 'a', title: 't', threadId: null })).toEqual({ id: 'a', title: 't', threadId: null })
  })
})

describe('isCheckBack', () => {
  it.each([
    ['agent', 'once', true],
    ['agent', 'interval', true],
    ['agent', 'fixed-time', true],
    ['agent', 'webhook', false],
    ['user', 'once', false],
    ['user', 'interval', false],
    ['system', 'once', false],
    [undefined, 'once', false],
    ['agent', undefined, false],
  ])('creator %s, schedule %s: %s', (createdBy, scheduleType, expected) => {
    expect(isCheckBack({ ...(createdBy === undefined ? {} : { createdBy }), ...(scheduleType === undefined ? {} : { scheduleType }) })).toBe(expected)
  })
})
