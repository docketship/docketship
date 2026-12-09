// docketship#2744: the hub ledger compares each shared part with its last read by a digest. A digest that is the part's JSON keeps a second copy of the
// part's text for the life of the hub (2.3 MB on a replica of the live hub); a hash keeps 64 characters.
import { randomBytes } from 'node:crypto'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { createHubLedger } from '../../../packages/hub/src/ledger-sync.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { THREAD_RECORDS_SET } from '../../../src/state/thread-record.js'

setFlagsFromString('--expose-gc')
const collect = async (): Promise<void> => {
  const gc = runInNewContext('gc') as () => void
  for (let i = 0; i < 3; i += 1) {
    gc()
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('hub ledger part digests (#2744)', () => {
  it('holds one copy of a part\'s text after a read, and still moves its version when the part changes', async () => {
    const store = createMemoryStateStore()
    const records = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`r${i}`, { login: 'example-owner', threadId: randomBytes(2000).toString('hex'), subject: `story:acme/app#${i}` }]))
    const text = Object.values(records).reduce((sum, record) => sum + record.threadId.length, 0)
    await store.putRecords(THREAD_RECORDS_SET, records)
    await collect()
    const before = process.memoryUsage().heapUsed
    const ledger = createHubLedger({ shared: store, reported: () => [], reportedVersion: () => 0, warn: () => undefined })
    await ledger.refresh()
    await collect()
    const retained = process.memoryUsage().heapUsed - before
    expect(ledger.threadRecordsFor('story:acme/app#1999')).toEqual([{ login: 'example-owner', threadId: records.r1999?.threadId }])
    // The parsed part holds the 4 MB of thread ids once; a JSON digest would hold them a second time.
    expect(retained).toBeLessThan(text * 1.5)

    const version = ledger.version()
    await store.putRecords(THREAD_RECORDS_SET, { extra: { login: 'example-owner', threadId: 'thread-extra', subject: 'story:acme/app#9999' } })
    await ledger.refresh()
    expect(ledger.version()).not.toBe(version)
    const settledVersion = ledger.version()
    await ledger.refresh()
    expect(ledger.version()).toBe(settledVersion)
  })
})
