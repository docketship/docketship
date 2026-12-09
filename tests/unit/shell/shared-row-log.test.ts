// #2112: the shared row log's reads keep each layer's newest entries, and a store that stops answering cannot grow the append queue without bound.
import { describe, expect, it } from 'vitest'
import { createSharedRowLog, readAllSharedRowLog, readSharedRowLog, ROW_LOG_CAP, ROW_LOG_SUBJECT_SET, SHARED_ROW_LOG_QUEUE_MAX } from '../../../packages/hub/src/rows/shared-row-log.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { StateStore } from '../../../src/state/state-store.js'

const entry = (n: number) => ({ at: `2026-11-06T12:${String(Math.floor(n / 60) % 60).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.${String(n).padStart(3, '0')}Z`, kind: 'attempt' as const, layer: 'action' as const, entry: { n } })

describe('readSharedRowLog', () => {
  it('keeps the newest ROW_LOG_CAP entries of a layer when the approximate trim left more', async () => {
    const stored = Array.from({ length: ROW_LOG_CAP + 80 }, (_, n) => ({ cursor: String(n), entry: entry(n) }))
    const store: Pick<StateStore, 'readAfter'> = { readAfter: async (log) => (log.startsWith('rowlog:action:') ? stored : []) }
    const entries = await readSharedRowLog(store, 'acme/app#1')
    expect(entries).toHaveLength(ROW_LOG_CAP)
    expect((entries.at(-1)?.entry as { n: number }).n).toBe(ROW_LOG_CAP + 79)
    expect((entries[0]?.entry as { n: number }).n).toBe(80)
  })
})

describe('createSharedRowLog', () => {
  it('drops entries past the queue cap while the store hangs, and warns once', async () => {
    let release: () => void = () => undefined
    const hang = new Promise<void>((resolve) => {
      release = resolve
    })
    const warnings: string[] = []
    const appended: unknown[] = []
    const store = { append: async (_log: string, item: unknown) => { await hang; appended.push(item); return '1-0' } } as unknown as StateStore
    const log = createSharedRowLog({ store, warn: (m) => warnings.push(m) })
    for (let n = 0; n < SHARED_ROW_LOG_QUEUE_MAX + 50; n++) log.append('acme/app#1', entry(n))
    expect(warnings).toHaveLength(1)
    release()
    await log.flush()
    expect(appended).toHaveLength(SHARED_ROW_LOG_QUEUE_MAX)
    expect(warnings.at(-1)).toContain('took entries again after 50')
  })
})

const transition = (at: string) => ({ at, kind: 'transition' as const, layer: 'core' as const, entry: { before: null, after: { section: 'ready' } } })

describe('transition claims (#2132)', () => {
  it('lets one bridge write the same transition twice inside the claim window, and stops a second bridge writing it', async () => {
    const store = createMemoryStateStore()
    const alpha = createSharedRowLog({ store, warn: () => undefined, claimant: 'alpha' })
    const beta = createSharedRowLog({ store, warn: () => undefined, claimant: 'beta' })
    alpha.append('acme/app#1', transition('2026-11-06T12:00:00.000Z'))
    alpha.append('acme/app#1', transition('2026-11-06T12:00:05.000Z'))
    beta.append('acme/app#1', transition('2026-11-06T12:00:06.000Z'))
    await Promise.all([alpha.flush(), beta.flush()])
    expect(await alpha.read('acme/app#1')).toHaveLength(2)
  })

  // STL-3: each writer stamps its own window and the causes it noted, so two bridges that derive one change write entries that differ in those two fields only.
  it('stops a second bridge writing a change whose entry differs from the first bridge\'s only in its window and cause', async () => {
    const store = createMemoryStateStore()
    const alpha = createSharedRowLog({ store, warn: () => undefined, claimant: 'alpha' })
    const beta = createSharedRowLog({ store, warn: () => undefined, claimant: 'beta' })
    const stamped = (at: string, since: string | null, cause: unknown[]) => ({ ...transition(at), entry: { before: null, after: { section: 'ready' }, window: { since, until: at }, cause } })
    alpha.append('acme/app#1', stamped('2026-11-06T12:00:00.000Z', null, [{ kind: 'op', ref: 'req-1', at: '2026-11-06T11:59:59.000Z', detail: 'snooze' }]))
    beta.append('acme/app#1', stamped('2026-11-06T12:00:00.400Z', '2026-11-06T11:59:58.000Z', []))
    await Promise.all([alpha.flush(), beta.flush()])
    expect(await alpha.read('acme/app#1')).toHaveLength(1)
  })
})

describe('readAllSharedRowLog (#2132)', () => {
  it('reads every indexed subject inside the window and the subject prefix, oldest first', async () => {
    const store = createMemoryStateStore()
    const log = createSharedRowLog({ store, warn: () => undefined })
    await store.putRecords(ROW_LOG_SUBJECT_SET, { 'acme/app#1': '', 'acme/app#2': '', 'other/app#1': '' })
    log.append('acme/app#1', { ...entry(1), at: '2026-11-06T12:00:03.000Z' })
    log.append('acme/app#2', { ...entry(2), at: '2026-11-06T12:00:01.000Z' })
    log.append('acme/app#2', { ...entry(3), at: '2026-11-06T11:00:00.000Z' })
    log.append('other/app#1', { ...entry(4), at: '2026-11-06T12:00:02.000Z' })
    await log.flush()
    const found = await readAllSharedRowLog(store, { since: '2026-11-06T12:00:00.000Z', subjectPrefix: 'acme/app#' })
    expect(found.map(({ subject }) => subject)).toEqual(['acme/app#2', 'acme/app#1'])
  })

  it('with latest, keeps each subject\'s newest entry of each layer (#4191)', async () => {
    const store = createMemoryStateStore()
    const log = createSharedRowLog({ store, warn: () => undefined })
    await store.putRecords(ROW_LOG_SUBJECT_SET, { 'acme/app#1': '', 'acme/app#2': '' })
    log.append('acme/app#1', { ...entry(1), at: '2026-11-06T12:00:01.000Z' })
    log.append('acme/app#1', { ...entry(2), at: '2026-11-06T12:00:05.000Z' })
    log.append('acme/app#2', { ...entry(3), at: '2026-11-06T12:00:03.000Z' })
    await log.flush()
    const found = await readAllSharedRowLog(store, { latest: true })
    expect(found.map(({ subject, entry: e }) => `${subject} ${(e.entry as { n: number }).n}`)).toEqual(['acme/app#2 3', 'acme/app#1 2'])
  })
})
