// docketship#2610 (reqts/self-healing.md): `record-not-final`. A runner that drops or marks the same automation record a second time in one hub process left it not final in the store.
// The hub writes the final status with the record and logs once. The writer here has a `mark` that never persists, which is the defect; `record` works.
import { describe, expect, it } from 'vitest'
import { guardRecordFinal } from '../../../packages/hub/src/record-final.ts'
import type { AutomationWriter } from '../../../packages/hub/src/row-thread-verbs.ts'
import type { AutomationRecord } from '../../../src/core/model.js'
import { healRig, type HealRig } from '../../helpers/hub-heal-rig.js'

const pending = (id = 'hub:old'): AutomationRecord => ({ commandId: id, threadId: 'thread-1', rule: 'settle-on-done', key: null, value: null, at: '2026-11-09T11:00:00.000Z', status: 'pending', attempts: 1 })

async function rig(): Promise<{ r: HealRig; writer: AutomationWriter }> {
  const r = await healRig()
  const lost: AutomationWriter = { record: (id, record) => r.writer.record(id, record), mark: async () => undefined }
  await r.store.putRecords('automation', { 'hub:old': pending(), 'hub:other': pending('hub:other') })
  await r.ledger.refresh()
  return { r, writer: guardRecordFinal({ writer: lost, heal: r.heal }) }
}

describe('record-not-final: a second drop of one record id in one hub process', () => {
  it('the first drop writes no heal record; the second repairs once and writes the final status with the record', async () => {
    const { r, writer } = await rig()
    await writer.mark('hub:old', 'dropped', pending())
    expect(await r.heals('record-not-final')).toHaveLength(0)
    expect((await r.store.getAllRecords('automation'))['hub:old']).toMatchObject({ status: 'pending' })

    await writer.mark('hub:old', 'dropped', pending())
    const heals = await r.heals('record-not-final')
    expect(heals).toHaveLength(1)
    expect(heals[0]).toMatchObject({ threadId: 'record:hub:old', key: 'settle-on-done:dropped', rule: 'heal:record-not-final' })
    expect(heals[0]?.value).toMatch(/pending/)
    expect((await r.store.getAllRecords('automation'))['hub:old']).toMatchObject({ status: 'dropped', commandId: 'hub:old', threadId: 'thread-1', rule: 'settle-on-done' })
    expect(r.warns.filter((w) => w.includes('hub:old'))).toHaveLength(1)
  })

  it('a third occurrence inside 24 h writes no second repair for the same subject', async () => {
    const { r, writer } = await rig()
    for (let i = 0; i < 4; i += 1) await writer.mark('hub:old', 'dropped', pending())
    expect(await r.heals('record-not-final')).toHaveLength(1)
    expect(r.warns.filter((w) => w.includes('hub:old'))).toHaveLength(1)
  })

  it('a record marked once, and a different record id, are left alone', async () => {
    const { r, writer } = await rig()
    await writer.mark('hub:old', 'dropped', pending())
    await writer.mark('hub:other', 'dropped', pending('hub:other'))
    expect(await r.heals('record-not-final')).toHaveLength(0)
  })

  it('a record written again starts a new life: its next mark is a first mark', async () => {
    const { r, writer } = await rig()
    await writer.mark('hub:old', 'sent', pending())
    await writer.record('hub:old', pending())
    await writer.mark('hub:old', 'sent', pending())
    expect(await r.heals('record-not-final')).toHaveLength(0)
  })

  it('a mark that throws is not a mark: retrying it is not a second drop', async () => {
    const r = await healRig()
    let fail = true
    const flaky: AutomationWriter = {
      record: (id, record) => r.writer.record(id, record),
      mark: async () => {
        if (fail) throw new Error('store down')
      },
    }
    const writer = guardRecordFinal({ writer: flaky, heal: r.heal })
    await expect(writer.mark('hub:old', 'dropped', pending())).rejects.toThrow('store down')
    fail = false
    await writer.mark('hub:old', 'dropped', pending())
    expect(await r.heals('record-not-final')).toHaveLength(0)
  })

  it('a repeat with no record to write is passed to the writer as before', async () => {
    const r = await healRig()
    const seen: string[] = []
    const writer = guardRecordFinal({ writer: { record: async () => undefined, mark: async (id) => void seen.push(id) }, heal: r.heal })
    await writer.mark('hub:x', 'dropped')
    await writer.mark('hub:x', 'dropped')
    expect(seen).toEqual(['hub:x', 'hub:x'])
    expect(await r.heals('record-not-final')).toHaveLength(0)
  })
})
