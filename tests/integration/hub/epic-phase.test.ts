// docketship#2953 (reqts/picker-home-redesign.md, piece 1): an epic carries a phase label (`phase:explore|build|tail`), and the hub logs one `epic_phase_log` row,
// with the epic's story count, each time the epic enters a phase. A second sync of the same label writes nothing.
import { describe, expect, it } from 'vitest'
import { createEpicPhaseLog, createEpicPhaseSync, EPIC_PHASE_LOG_SET } from '../../../packages/hub/src/epic-phase.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { epicKeyOf, type IssueFacts } from '../../../src/core/model.js'
import { issueFacts } from '../../helpers/core-row-source.js'

const REPO = 'docketship/docketship'
const child = (n: number, state: 'open' | 'closed') => ({ ref: `${REPO}#${n}`, state })

/** An epic issue with `stories` sub-issues, 2 of them closed. */
const epic = (labels: string[], stories = 5): IssueFacts =>
  issueFacts(REPO, 2950, {
    key: epicKeyOf(REPO, 2950),
    kind: 'epic',
    labels: ['epic', ...labels],
    children: Array.from({ length: stories }, (_, i) => child(3000 + i, i < 2 ? 'closed' : 'open')),
  })

function rig() {
  const store = createMemoryStateStore()
  const warns: string[] = []
  let clock = Date.parse('2026-11-10T12:00:00Z')
  const log = createEpicPhaseLog({ store, now: () => new Date(clock), warn: (m) => warns.push(m) })
  return { store, warns, log, advance: (ms: number) => (clock += ms) }
}

describe('epic_phase_log: an epic entering a phase', () => {
  it('an epic gaining phase:build writes one row with its open and closed story count, and a second sync writes none', async () => {
    const { store, log } = rig()
    await log.observe([epic([])])
    expect(Object.keys(await store.getAllRecords(EPIC_PHASE_LOG_SET))).toHaveLength(0)

    await log.observe([epic(['phase:build'])])
    const rows = Object.values(await store.getAllRecords(EPIC_PHASE_LOG_SET))
    expect(rows).toEqual([{ repo: REPO, epic: 2950, phase: 'build', storyCount: 5, at: '2026-11-10T12:00:00.000Z' }])

    await log.observe([epic(['phase:build'])])
    await log.observe([epic(['phase:build'], 7)])
    expect(Object.keys(await store.getAllRecords(EPIC_PHASE_LOG_SET))).toHaveLength(1)
  })

  it('a hub restart reads the held log, so the same label writes no second row', async () => {
    const { store, log } = rig()
    await log.observe([epic(['phase:build'])])
    const restarted = createEpicPhaseLog({ store, now: () => new Date('2026-11-11T00:00:00Z'), warn: () => undefined })
    await restarted.observe([epic(['phase:build'])])
    expect(Object.keys(await store.getAllRecords(EPIC_PHASE_LOG_SET))).toHaveLength(1)
  })

  it('a change of phase writes a row for the new phase, and a return to an earlier phase writes another', async () => {
    const { store, log, advance } = rig()
    await log.observe([epic(['phase:explore'], 2)])
    advance(60_000)
    await log.observe([epic(['phase:build'], 4)])
    advance(60_000)
    await log.observe([epic(['phase:tail'], 6)])
    advance(60_000)
    await log.observe([epic(['phase:build'], 6)])
    const rows = Object.values(await store.getAllRecords(EPIC_PHASE_LOG_SET)) as Array<{ phase: string; storyCount: number }>
    expect(rows.map((r) => [r.phase, r.storyCount])).toEqual([['explore', 2], ['build', 4], ['tail', 6], ['build', 6]])
  })

  it('a story, a closed epic and an epic with two phase labels write nothing', async () => {
    const { store, log, warns } = rig()
    const story = issueFacts(REPO, 2953, { labels: ['story', 'phase:build'] })
    const closed = { ...epic(['phase:build']), state: 'closed' as const }
    await log.observe([story, closed, epic(['phase:build', 'phase:tail'])])
    expect(Object.keys(await store.getAllRecords(EPIC_PHASE_LOG_SET))).toHaveLength(0)
    expect(warns).toEqual([])
  })

  it('a failed write warns, changes nothing observed, and the next sync writes the row', async () => {
    const { store, warns } = rig()
    let fail = true
    const flaky = { getAllRecords: store.getAllRecords.bind(store), putRecords: async (set: string, records: Record<string, unknown>) => (fail ? Promise.reject(new Error('store down')) : store.putRecords(set, records)) }
    const log = createEpicPhaseLog({ store: flaky, now: () => new Date('2026-11-10T12:00:00Z'), warn: (m) => warns.push(m) })
    await log.observe([epic(['phase:build'])])
    expect(warns.join('\n')).toMatch(/store down/)
    fail = false
    await log.observe([epic(['phase:build'])])
    expect(Object.keys(await store.getAllRecords(EPIC_PHASE_LOG_SET))).toHaveLength(1)
  })
})

describe('epic phase sync: the mirror-change hook', () => {
  it('a burst of wakes during one read costs one more read, and the row is written once', async () => {
    const { store, log } = rig()
    let reads = 0
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    const sync = createEpicPhaseSync({
      log,
      read: async () => {
        reads += 1
        await gate
        return [epic(['phase:build'])]
      },
      warn: () => undefined,
    })
    const first = sync.wake()
    void sync.wake()
    void sync.wake()
    release()
    await first
    expect(reads).toBe(2)
    expect(Object.keys(await store.getAllRecords(EPIC_PHASE_LOG_SET))).toHaveLength(1)
  })

  it('a failed read warns and the next wake reads again', async () => {
    const { log } = rig()
    const warns: string[] = []
    let fail = true
    const sync = createEpicPhaseSync({ log, read: async () => (fail ? Promise.reject(new Error('mirror down')) : []), warn: (m) => warns.push(m) })
    await sync.wake()
    expect(warns.join('\n')).toMatch(/mirror down/)
    fail = false
    await sync.wake()
    expect(warns).toHaveLength(1)
  })
})
