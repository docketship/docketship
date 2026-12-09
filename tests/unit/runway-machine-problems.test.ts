// The owner, 2026-11-25: a machine whose T3 sources give no fresh read is named in the Runway response, so its accounts never drop out unseen.
import { describe, expect, it } from 'vitest'
import { machineProblemsOf } from '../../src/usage/runway-response.js'

const NOW = new Date('2026-11-25T15:00:00.000Z')
const ago = (min: number): string => new Date(NOW.getTime() - min * 60_000).toISOString()

describe('machineProblemsOf', () => {
  it('names nothing for a connected machine with a report under 15 minutes old', () => {
    expect(machineProblemsOf({ machines: ['a'], connected: ['a'], reportAt: new Map([['a', ago(4)]]), now: NOW, startedAt: new Date(ago(60)) })).toEqual([])
  })

  it('names a connected machine with no report once the hub has run 15 minutes, and not before', () => {
    expect(machineProblemsOf({ machines: ['a'], connected: ['a'], reportAt: new Map(), now: NOW, startedAt: new Date(ago(5)) })).toEqual([])
    expect(machineProblemsOf({ machines: ['a'], connected: ['a'], reportAt: new Map(), now: NOW, startedAt: new Date(ago(40)) })).toEqual([{ machineId: 'a', message: 'no T3 report since the hub started 40 min ago' }])
  })

  it('names a listed machine whose agent is gone, with or without a report, in machine order, and reads hours from two hours up', () => {
    expect(machineProblemsOf({ machines: ['b', 'a'], connected: [], reportAt: new Map([['a', ago(180)]]), now: NOW, startedAt: new Date(ago(1)) })).toEqual([
      { machineId: 'a', message: 'agent not connected · last T3 report 3 h ago' },
      { machineId: 'b', message: 'agent not connected' },
    ])
  })
})
