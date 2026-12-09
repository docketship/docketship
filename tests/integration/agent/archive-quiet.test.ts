// docketship#2148 at the agent boundary: a hub `settle` command archives a quiet thread in T3 and leaves a thread with an open user-input request listed.
import { describe, expect, it } from 'vitest'
import type { AgentLinkThread } from '@docketship/contracts'
import { createT3Commands, type T3CommandClient } from '../../../packages/agent/src/index.js'
import { archiveQuietOption } from '../../../packages/agent/src/t3-live.js'

const T1 = '2026-10-09T11:00:00.000Z'
const link = (threadId: string, openUserInput: AgentLinkThread['openUserInput'], text = 'Finished.'): AgentLinkThread => ({
  threadId, title: 't', projectId: 'proj-main', createdAt: T1, updatedAt: T1, settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null,
  parentThreadId: null, runs: [{ runId: 'r1', ordinal: 1, status: 'completed', requestedAt: T1, error: null }], messages: [{ id: 'm1', role: 'assistant', createdAt: T1, text, streaming: false, createdBy: null }], openUserInput, subagents: [], scheduledTasks: [], modelSelection: null,
}) as AgentLinkThread

function rig(archiveQuiet?: boolean, failArchive = false) {
  const calls: string[] = []
  const client = {
    launchThread: async () => ({ threadId: 'x' }),
    deleteThread: async () => ({ sequence: 1 }),
    settleThread: async (i: { commandId: string; threadId: string }) => { calls.push(`settle:${i.threadId}:${i.commandId}`); return { sequence: 1 } },
    archiveThread: async (i: { commandId: string; threadId: string }) => { if (failArchive) throw new Error('T3 unreachable'); calls.push(`archive:${i.threadId}:${i.commandId}`); return { sequence: 1 } },
    unarchiveThread: async (i: { commandId: string; threadId: string }) => { calls.push(`unarchive:${i.threadId}:${i.commandId}`); return { sequence: 1 } },
    dispatchMessage: async () => ({ sequence: 1 }),
    interruptRun: async () => ({ sequence: 1 }),
  } as unknown as T3CommandClient
  const commands = createT3Commands({ client, newId: () => 'gen', openThread: async () => {}, environmentId: () => null, ...(archiveQuiet === undefined ? {} : { archiveQuiet }) })
  const known = new Map([['quiet', link('quiet', null)], ['asking', link('asking', { text: 'Which branch?', askedAt: T1 })], ['prose', link('prose', null, 'Which branch should I use?')]])
  return { calls, commands, known, run: (threadId: string, parked?: boolean, launched?: boolean, rule?: string) => commands.run({ v: 1, kind: 'settle', requestId: 'req-1', threadId, ...(parked === undefined ? {} : { parked }), ...(launched === undefined ? {} : { launched }), ...(rule === undefined ? {} : { rule }) } as never, known) }
}

describe('settle command with archiveQuiet', () => {
  it.each(['settle-blocked', 'settle-cancelled', 'settle-guard'])('(#2255) leaves a quiet thread listed when the hub settled it under %s', async (rule) => {
    const r = rig(true)
    const result = await r.run('quiet', false, true, rule)
    expect(r.calls).toEqual(['settle:quiet:req-1'])
    expect(result.archived).toBeUndefined()
  })

  it.each(['settle-on-done', 'settle-superseded'])('(#2255) archives a quiet thread the hub settled under %s and says so in the reply', async (rule) => {
    const r = rig(true)
    const result = await r.run('quiet', false, true, rule)
    expect(r.calls).toEqual(['settle:quiet:req-1', 'archive:quiet:req-1:archive'])
    expect(result.archived).toBe(true)
  })

  it('archives a thread with no open user-input request after settling it', async () => {
    const r = rig(true)
    await r.run('quiet', false, true)
    expect(r.calls).toEqual(['settle:quiet:req-1', 'archive:quiet:req-1:archive'])
  })

  it('leaves a thread with an open user-input request listed', async () => {
    const r = rig(true)
    await r.run('asking', false, true)
    expect(r.calls).toEqual(['settle:asking:req-1'])
  })

  it('archives nothing when archiveQuiet is not set', async () => {
    const r = rig()
    await r.run('quiet')
    expect(r.calls).toEqual(['settle:quiet:req-1'])
  })

  it('leaves a thread listed when its story is parked', async () => {
    const r = rig(true)
    await r.run('quiet', true, true)
    expect(r.calls).toEqual(['settle:quiet:req-1'])
  })

  it('leaves a hand-started thread listed when the hub says docketship did not launch it', async () => {
    const r = rig(true)
    await r.run('quiet', false, false)
    expect(r.calls).toEqual(['settle:quiet:req-1'])
  })

  it('leaves a thread listed when the command does not say whether docketship launched it', async () => {
    const r = rig(true)
    await r.run('quiet', false)
    expect(r.calls).toEqual(['settle:quiet:req-1'])
  })

  it('leaves a thread listed when the command does not say whether the story is parked', async () => {
    const r = rig(true)
    await r.run('quiet')
    expect(r.calls).toEqual(['settle:quiet:req-1'])
  })

  it('leaves a thread listed when it ended on a prose question', async () => {
    const r = rig(true)
    await r.run('prose', false, true)
    expect(r.calls).toEqual(['settle:prose:req-1'])
  })

  it('reports the settle as done when the archive fails', async () => {
    const r = rig(true, true)
    await expect(r.run('quiet', false, true)).resolves.toEqual({})
    expect(r.calls).toEqual(['settle:quiet:req-1'])
  })

  it('unarchives a thread this agent archived before it sends the thread a message', async () => {
    const r = rig(true)
    await r.run('quiet', false, true)
    await r.commands.run({ v: 1, kind: 'message', requestId: 'req-2', threadId: 'quiet', text: 'wake' } as never, r.known)
    expect(r.calls).toEqual(['settle:quiet:req-1', 'archive:quiet:req-1:archive', 'unarchive:quiet:req-2:unarchive'])
  })
})

describe('(#2255) the agent reads archiveQuietThreads from the config the bridge reads', () => {
  it('turns archiveQuiet on for a config that sets archiveQuietThreads and leaves it off otherwise', () => {
    expect(archiveQuietOption({ archiveQuietThreads: true })).toEqual({ archiveQuiet: true })
    expect(archiveQuietOption({ archiveQuietThreads: false })).toEqual({})
    expect(archiveQuietOption({})).toEqual({})
  })
})
