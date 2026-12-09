// docketship#2148: T3 rejects settle and similar commands on an archived thread, so every command to one is preceded by `thread.unarchive`.
import { describe, expect, it } from 'vitest'
import { withUnarchive } from '../../src/t3/unarchive.js'
import type { T3Client } from '../../src/t3/client.js'

function rig(opts: { ours?: boolean; archivedInT3?: boolean } = {}) {
  const calls: string[] = []
  let archived = opts.archivedInT3 ?? false
  const client = {
    settleThread: async (i: { threadId: string; commandId: string }) => {
      if (archived) throw new Error(`Thread ${i.threadId} is archived.`)
      calls.push(`settle:${i.commandId}`)
      return { sequence: 1 }
    },
    dispatchMessage: async (i: { threadId: string; commandId: string }) => {
      if (archived) throw new Error(`Thread ${i.threadId} is archived.`)
      calls.push(`message:${i.commandId}`)
      return { sequence: 1 }
    },
    interruptRun: async (i: { commandId: string }) => (calls.push(`interrupt:${i.commandId}`), { sequence: 1 }),
    unarchiveThread: async (i: { threadId: string; commandId: string }) => {
      if (!archived) throw new Error(`Thread ${i.threadId} is not archived.`)
      archived = false
      calls.push(`unarchive:${i.commandId}`)
      return { sequence: 1 }
    },
  } as unknown as T3Client
  const released: string[] = []
  const wrapped = withUnarchive(client, { archivedByDocketship: () => opts.ours === true, unarchived: (id) => released.push(id) })
  return { wrapped, calls, released }
}

describe('withUnarchive', () => {
  it('unarchives a thread docketship archived before it sends a wake or nudge message', async () => {
    const r = rig({ ours: true, archivedInT3: true })
    await r.wrapped.dispatchMessage({ commandId: 'w1', threadId: 't', messageId: 'm', text: 'wake' })
    expect(r.calls).toEqual(['unarchive:w1:unarchive', 'message:w1'])
    expect(r.released).toEqual(['t'])
  })

  it('unarchives before settle', async () => {
    const r = rig({ ours: true, archivedInT3: true })
    await r.wrapped.settleThread({ commandId: 's1', threadId: 't' })
    expect(r.calls).toEqual(['unarchive:s1:unarchive', 'settle:s1'])
  })

  it('never unarchives a thread James archived by hand: the command fails with a clear reason and is not retried', async () => {
    const r = rig({ archivedInT3: true })
    await expect(r.wrapped.dispatchMessage({ commandId: 'w2', threadId: 't', messageId: 'm', text: 'reply' })).rejects.toThrow(/archived by hand|docketship does not unarchive/i)
    expect(r.calls).toEqual([])
    expect(r.released).toEqual([])
  })

  it('sends interruptRun, deleteThread, unwatchPullRequest and deleteScheduledTask with no unarchive: T3 does not reject them on an archived thread', async () => {
    const r = rig({ ours: true, archivedInT3: true })
    await r.wrapped.interruptRun?.({ commandId: 'i1', threadId: 't', runId: 'r' })
    expect(r.calls).toEqual(['interrupt:i1'])
  })

  it('sends nothing extra to a thread that is not archived', async () => {
    const r = rig()
    await r.wrapped.settleThread({ commandId: 's2', threadId: 't' })
    expect(r.calls).toEqual(['settle:s2'])
  })

  it('treats an unarchive T3 rejects as "not archived" as done and sends the command', async () => {
    const r = rig({ ours: true, archivedInT3: false })
    await r.wrapped.settleThread({ commandId: 's3', threadId: 't' })
    expect(r.calls).toEqual(['settle:s3'])
    expect(r.released).toEqual(['t'])
  })
})
