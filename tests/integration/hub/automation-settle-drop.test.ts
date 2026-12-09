// A stale pending hub settle record is dropped once and stays dropped, across passes and across a hub restart.
// The runner writes through the real `createAutomationWriter` over a memory store and reads the merged ledger back through `createHubLedger`, as serve.ts wires them.
import { describe, expect, it } from 'vitest'
import { createHubLedger, createAutomationWriter, writableAutomationStore } from '../../../packages/hub/src/index.ts'
import { createSettleRunner } from '../../../packages/hub/src/automation-settle.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type ThreadFacts } from '../../../src/core/model.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { closedIssue, iso, message, MIN, REPO, STORY, T0, THREAD, thread } from '../../helpers/runtime-fixtures.js'
import { withRowFeed } from '../../helpers/hub-row-feed.js'

/** A thread settled a minute ago: a pending settle-on-done for it is no longer due. */
const settledThread = (): ThreadFacts => thread({ messages: [message('m1', 'done.\nYOU CAN SETTLE THIS ISSUE NOW.')], settledAt: iso(-MIN), updatedAt: iso(-MIN) })
const pending = (): AutomationRecord => ({
  commandId: 'hub:old', threadId: THREAD, rule: 'settle-on-done', key: null, value: null, at: iso(-60 * MIN), attemptedAt: iso(-45 * MIN), status: 'pending', attempts: 1,
  payload: { action: { rule: 'settle-on-done', threadId: THREAD, subject: STORY } },
}) as AutomationRecord

async function rig() {
  const store = createMemoryStateStore()
  const ledger = createHubLedger({ shared: store, reported: () => [], reportedVersion: () => 0, warn: () => undefined })
  const warns: string[] = []
  let derives = 0
  const build = () => createSettleRunner({
    sources: withRowFeed({
      github: () => ({ issues: [closedIssue()], prs: [], envs: [], problem: null }),
      threads: async () => { derives += 1; return [settledThread()] },
      ledger: () => ledger.ledger(),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } }),
    }, () => new Date(T0)),
    holds: async () => true,
    threads: { command: async () => { throw new Error('a dropped record sends nothing') } },
    automation: createAutomationWriter(writableAutomationStore(store)),
    afterWrite: () => ledger.settle(),
    newId: () => 'rec',
    now: () => new Date(T0),
    warn: (m) => void warns.push(m),
  })
  await store.putRecords('automation', { 'hub:old': pending() })
  await ledger.refresh()
  return { build, store, derives: () => derives, warns }
}

const dropWarns = (warns: string[]): string[] => warns.filter((w) => w.includes('no longer due'))

describe('a dropped hub settle record stays dropped', () => {
  it('pass 2 does not drop the record again and does not derive for it', async () => {
    const r = await rig()
    const runner = r.build()
    await runner.pass()
    expect(dropWarns(r.warns)).toHaveLength(1)
    expect((await r.store.getAllRecords('automation'))['hub:old']).toMatchObject({ status: 'dropped' })
    const before = r.derives()
    await runner.pass()
    const second = r.derives() - before
    await runner.pass()
    expect(dropWarns(r.warns)).toHaveLength(1)
    // Pass 2 reads the inputs the pass itself needs and nothing for the dropped record.
    const third = r.derives() - before - second
    expect(third).toBe(second)
  })

  it('a new runner over the same store (a hub restart) finds the record dropped and does not drop it again', async () => {
    const r = await rig()
    await r.build().pass()
    expect(dropWarns(r.warns)).toHaveLength(1)
    const restarted = r.build()
    await restarted.pass()
    await restarted.pass()
    expect(dropWarns(r.warns)).toHaveLength(1)
  })

  it('a runner that never put the record writes the dropped status to the store', async () => {
    const r = await rig()
    await r.build().pass()
    expect((await r.store.getAllRecords('automation'))['hub:old']).toMatchObject({ status: 'dropped', commandId: 'hub:old' })
  })

  it('the automation writer marks a record it never recorded when it is handed the record', async () => {
    const store = createMemoryStateStore()
    const writer = createAutomationWriter(writableAutomationStore(store))
    await writer.mark('hub:old', 'sent', pending())
    expect((await store.getAllRecords('automation'))['hub:old']).toMatchObject({ status: 'sent', commandId: 'hub:old', threadId: THREAD })
  })

  it('the automation writer fails a mark with no record to write, so a caller does not read a no-op as a write', async () => {
    const writer = createAutomationWriter(writableAutomationStore(createMemoryStateStore()))
    await expect(writer.mark('hub:unknown', 'dropped')).rejects.toThrow(/hub:unknown/)
  })
})
