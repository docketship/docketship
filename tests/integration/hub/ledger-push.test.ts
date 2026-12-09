// #2584 phase P5 (reqts/hub-event-derive.md rule 8): the hub's ledger refresh wakes on an entry of the bridges' `ledger:changes` log through a blocking read, so no 10 s poll timer runs.
// A memory store and a fake scheduler stand in for Redis and the clock; the scheduler never advances, so any refresh below came from the log.
import { afterEach, describe, expect, it } from 'vitest'
import { createHubLedger, type HubLedger } from '../../../packages/hub/src/ledger-sync.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

const until = async <T>(read: () => T, done: (value: T) => boolean): Promise<T> => {
  const deadline = Date.now() + 3000
  let value = read()
  while (!done(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    value = read()
  }
  return value
}

const launch = (threadId: string) => ({ threadId, subjectKey: 'story:Acme/App#7', kind: 'start', createdAt: '2026-11-05T11:30:00.000Z', attempts: 1, attemptedAt: '2026-11-05T11:30:00.000Z', errorCode: 'internal', errorText: 'boom', dismissedAt: null, owner: 'mars' })

function rig() {
  const raw = createMemoryStateStore()
  const delays: number[] = []
  const warnings: string[] = []
  const ledger: HubLedger = createHubLedger({
    shared: raw,
    reported: () => [],
    reportedVersion: () => 0,
    warn: (message) => warnings.push(message),
    timers: { random: () => 0.5, schedule: (_run, delayMs) => { delays.push(delayMs); return () => undefined } },
  })
  cleanups.push(() => ledger.stop())
  return { raw, ledger, delays, warnings }
}

describe('the hub ledger refresh wakes on the bridges change log (#2584 P5)', () => {
  it('reads a record named by an XADD to ledger:changes with the clock never advancing', async () => {
    const { raw, ledger } = rig()
    await ledger.refresh()
    ledger.start(3_600_000)
    const before = ledger.version()
    await raw.putRecords('launch', { 'story:Acme/App#7': launch('thr-pushed') })
    await raw.append('ledger:changes', { set: 'launch', id: 'story:Acme/App#7' })
    expect(await until(() => ledger.version(), (version) => version !== before)).not.toBe(before)
    expect(JSON.stringify(ledger.ledger())).toContain('thr-pushed')
  })

  it('reads again for a second entry after the first', async () => {
    const { raw, ledger } = rig()
    await ledger.refresh()
    ledger.start(3_600_000)
    await raw.putRecords('launch', { a: launch('thr-first') })
    await raw.append('ledger:changes', { set: 'launch', id: 'a' })
    await until(() => JSON.stringify(ledger.ledger()), (text) => text.includes('thr-first'))
    await raw.putRecords('launch', { b: launch('thr-second') })
    await raw.append('ledger:changes', { set: 'launch', id: 'b' })
    expect(await until(() => JSON.stringify(ledger.ledger()), (text) => text.includes('thr-second'))).toContain('thr-second')
  })

  it('arms one safety refresh at the given period with a jittered phase, and no 10 s timer', async () => {
    const { ledger, delays } = rig()
    ledger.start(300_000)
    // random() is 0.5: the first wake lands at half a period.
    expect(delays).toEqual([150_000])
    expect(delays).not.toContain(10_000)
  })

  it('stops watching at stop: an entry appended afterwards is not read', async () => {
    const { raw, ledger } = rig()
    await ledger.refresh()
    ledger.start(3_600_000)
    ledger.stop()
    const before = ledger.version()
    await raw.putRecords('launch', { c: launch('thr-after-stop') })
    await raw.append('ledger:changes', { set: 'launch', id: 'c' })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(ledger.version()).toBe(before)
  })
})
