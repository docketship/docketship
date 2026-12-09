import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createRowLog } from '../../packages/hub/src/rows/row-log.js'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'
import { openStateStore } from '../../src/state/open-state-store.js'
import type { StateStore } from '../../src/state/state-store.js'
import { tmpDir } from '../helpers/tmp.js'

// #840 behavior 6: the autostart count comes from the row log's accepted autostart attempts, so a restart does not reset it.
// #2132: the count reads this host's autostart stream in the state store, loaded by `start`; no call scans the log (#1878 measured 138,411 rows scanned per call).
const at = (minutes: number) => new Date(Date.parse('2026-10-24T12:00:00.000Z') + minutes * 60_000).toISOString()

describe('RowLog.autostartsSince (#840)', () => {
  const setup = async () => {
    const store = createMemoryStateStore()
    const log = createRowLog(store, () => at(0), 'alpha')
    await log.start()
    return { store, log }
  }
  const attempt = (op: string, outcome: 'accepted' | 'refused' | 'failed', args: Record<string, unknown>) => ({ op, requestId: 'req-1', actor: 'autostart' as const, durationMs: 0, args, outcome, httpStatus: outcome === 'accepted' ? 200 : 500 })

  it('counts accepted start attempts with args.autostart true, across subjects, at or after the cutoff', async () => {
    const { log } = await setup()
    log.recordAction('acme/widgets#1', attempt('start', 'accepted', { autostart: true }), at(-30))
    log.recordAction('acme/widgets#2', attempt('start', 'accepted', { autostart: true }), at(-59))
    log.recordAction('acme/other#9', attempt('start', 'accepted', { autostart: true }), at(-1))
    expect(log.autostartsSince(at(-60))).toBe(3)
  })

  it('skips an attempt older than the cutoff', async () => {
    const { log } = await setup()
    log.recordAction('acme/widgets#1', attempt('start', 'accepted', { autostart: true }), at(-61))
    expect(log.autostartsSince(at(-60))).toBe(0)
  })

  it('skips refused and failed attempts, pressed Starts, and other ops', async () => {
    const { log } = await setup()
    log.recordAction('acme/widgets#1', attempt('start', 'refused', { autostart: true }), at(-5))
    log.recordAction('acme/widgets#2', attempt('start', 'failed', { autostart: true }), at(-5))
    log.recordAction('acme/widgets#3', attempt('start', 'accepted', {}), at(-5))
    log.recordAction('acme/widgets#4', attempt('start', 'accepted', { autostart: false }), at(-5))
    log.recordAction('acme/widgets#5', attempt('answer', 'accepted', { autostart: true }), at(-5))
    expect(log.autostartsSince(at(-60))).toBe(0)
  })

  it('survives a restart: a second log over the same store reads the same count', async () => {
    const { store, log } = await setup()
    log.recordAction('acme/widgets#1', attempt('start', 'accepted', { autostart: true }), at(-5))
    await log.flush()
    const restarted = createRowLog(store, () => at(0), 'alpha')
    await restarted.start()
    expect(restarted.autostartsSince(at(-60))).toBe(1)
  })

  it('counts only this host: another bridge on the shared store keeps its own count', async () => {
    const { store, log } = await setup()
    log.recordAction('acme/widgets#1', attempt('start', 'accepted', { autostart: true }), at(-5))
    await log.flush()
    const beta = createRowLog(store, () => at(0), 'beta')
    await beta.start()
    expect(beta.autostartsSince(at(-60))).toBe(0)
  })

  it('survives a restart: autostarts written to a sqlite state.db count again after the file is closed and reopened', async () => {
    const file = join(tmpDir('row-log-limits-'), 'state.db')
    const first = openStateStore(`sqlite:${file}`)
    const log = createRowLog(first, () => at(0), 'alpha')
    await log.start()
    log.recordAction('acme/widgets#1', attempt('start', 'accepted', { autostart: true }), at(-20))
    log.recordAction('acme/widgets#2', attempt('start', 'accepted', { autostart: true }), at(-10))
    expect(log.autostartsSince(at(-60))).toBe(2)
    await log.flush()
    await first.close()
    const second = openStateStore(`sqlite:${file}`)
    const reopened = createRowLog(second, () => at(0), 'alpha')
    await reopened.start()
    expect(reopened.autostartsSince(at(-60))).toBe(2)
    await second.close()
  })

  it('answers from memory after start: a call reads the store no more', async () => {
    const base = createMemoryStateStore()
    let reads = 0
    const counted: StateStore = { ...base, readAfter: async (log, cursor, opts) => { reads += 1; return base.readAfter(log, cursor, opts) }, getAllRecords: async (set) => { reads += 1; return base.getAllRecords(set) } }
    const log = createRowLog(counted, () => at(0), 'alpha')
    await log.start()
    const afterStart = reads
    log.recordAction('acme/widgets#1', attempt('start', 'accepted', { autostart: true }), at(-5))
    for (let i = 0; i < 50; i += 1) log.autostartsSince(at(-60))
    expect(reads).toBe(afterStart)
  })

  it('answers null, not 0, when the autostarts could not be loaded', async () => {
    const base = createMemoryStateStore()
    const down: StateStore = { ...base, readAfter: async () => { throw new Error('store down') } }
    const log = createRowLog(down, () => at(0), 'alpha')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await log.start()
      expect(log.autostartsSince(at(-60))).toBeNull()
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})
