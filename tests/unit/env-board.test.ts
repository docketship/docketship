import { describe, expect, it } from 'vitest'
import { machineName, machineTileOf, repoRowsOf, repoStatus, slotCountsOf, slotNote, type EnvMachine, type RepoRow } from '../../src/core/env-board.js'

// reqts/frame-summary-screen.md: the picker's System health, Pace and Backlog cards as data. The values below are the hub's /api/env on 2026-11-18.
const alpha: EnvMachine = { machine: 'Alpha-2.local', state: 'ok', loadOne: 6.4, maxLoad: 8, cores: 6, loadPerCore: 1.07, cpuBusy: 0.4247, freeMemoryPct: 33, slots: { total: 6, busy: 1, reserved: 2, waiting: 5 } }
const beta: EnvMachine = { machine: 'Beta.local', state: 'ok', loadOne: 2.4, maxLoad: null, cores: 10, loadPerCore: 0.24, cpuBusy: 0.164, freeMemoryPct: 41, slots: { total: 8, busy: 2, reserved: 0, waiting: 6 } }

describe('machineTileOf', () => {
  it('names the machine and reads its load, CPU and free memory', () => {
    const tile = machineTileOf(beta)
    expect(tile).toMatchObject({ machine: 'Beta.local', name: 'Beta', hot: false, read: '0.2/core · 16% CPU · 41% mem free', tickPct: null })
    expect(tile.fillPct).toBeGreaterThan(0)
    expect(tile.fillPct).toBeLessThanOrEqual(100)
  })

  it('puts the limit tick on the meter when the machine has a max load, and drops an unreported CPU or memory', () => {
    const tile = machineTileOf({ ...alpha, state: 'hot', cpuBusy: null, freeMemoryPct: null })
    expect(tile.hot).toBe(true)
    expect(tile.read).toBe('1.1/core')
    expect(tile.tickPct).not.toBeNull()
    expect(machineName('studio.example.net')).toBe('Studio')
  })
})

describe('slotCountsOf', () => {
  it('adds every machine\'s slots: 14 slots, 3 busy, 9 open, 2 kept, 11 waiting', () => {
    const counts = slotCountsOf([alpha, beta])
    expect(counts).toEqual({ busy: 3, open: 9, reserved: 2, waiting: 11 })
    expect(counts === null ? '' : slotNote(counts)).toBe('3 busy · 9 open · 2 kept for you · 11 waiting on you')
  })

  it('is null when no machine reports slots, and leaves out the waiting clause at zero', () => {
    expect(slotCountsOf([{ slots: null }])).toBeNull()
    expect(slotNote({ busy: 1, open: 2, reserved: 0, waiting: 0 })).toBe('1 busy · 2 open · 0 kept for you')
  })
})

const repo = (over: Partial<RepoRow>): RepoRow => ({ repo: 'acme/prediction', addEpicBy: null, open: 258, perDay: 13, recentPerDay: 12, addedPerDay: 13.9, blocked: 0, days: 19, donePct: 40, ...over })

describe('repoRowsOf and repoStatus', () => {
  it('lists the repo that closes most first, with its net flow, days and status', () => {
    const rows = repoRowsOf([repo({ repo: 'docketship/docketship', open: 25, perDay: 24, recentPerDay: 24, addedPerDay: 24.8, days: 1 }), repo({}), repo({ repo: 'acme/careers-ops', open: 5, perDay: 0, recentPerDay: 0, addedPerDay: 0, days: null })])
    expect(rows.map((r) => [r.name, r.status, r.rate, r.days])).toEqual([
      ['docketship', 'finishing', '0.8/d', '1 d'],
      ['prediction', 'growing', '0.9/d', '19 d'],
      ['careers-ops', 'idle', '0/d', '—'],
    ])
  })

  it('reads a repo whose open work waits on the owner as stuck, and a repo that closes more than it adds as shrinking', () => {
    expect(repoStatus(repo({ open: 20, blocked: 2, days: 30 }), 9)).toBe('stuck')
    expect(repoStatus(repo({ open: 20, perDay: 3, recentPerDay: 3, addedPerDay: 1, days: 20 }), 0)).toBe('shrinking')
  })
})
