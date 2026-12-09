// docketship#4256: a failed `delivery.<rule>` journal event names the machine, the hub-to-agent command and the timeout when the agent did not answer or was not connected.
// A fake agent is a raw WebSocket that says hello and a snapshot, then never replies (or hangs up). The delivery loop runs over the real agent link and a journal over a memory store.
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { afterAll, describe, expect, it } from 'vitest'
import { startDelivery, type DeliveryDeps, type RecordBase } from '../../../packages/hub/src/automation-delivery.ts'
import { createAgentLink, createMemoryThreadStore, type AgentLink } from '../../../packages/hub/src/index.ts'
import { createJournal, createNodeJournalFiles } from '../../../packages/hub/src/journal.ts'
import { createJournalWriters } from '../../../packages/hub/src/journal-writers.ts'
import type { AutomationAction, AutomationRecord, SubjectKey } from '../../../src/core/model.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'

const TOKEN = 'test-token'
const STORY: SubjectKey = 'story:o/r#1'
const THREAD = 'thr-s'
const MACHINE = 'silent'
const TIMEOUT_MS = 120
const BASE: RecordBase = { threadId: THREAD, rule: 'settle-on-done', key: null, value: null }
const ACTION: AutomationAction = { rule: 'settle-on-done', threadId: THREAD, subject: STORY }

const servers: Server[] = []
const sockets: WebSocket[] = []
const links: AgentLink[] = []
const dirs: string[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  for (const link of links) link.close()
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** A hub whose link has one thread on machine `silent`, reported by a socket that never replies to a command. */
async function rig() {
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: TIMEOUT_MS, log: () => undefined, newId: (() => { let n = 0; return () => `req-${++n}` })() })
  links.push(link)
  const server = createServer()
  link.attach(server, TOKEN)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: MACHINE, agentVersion: '0', t3EnvironmentId: null, bootId: 'b', lastSeq: 0 }))
  const at = '2026-11-25T12:00:00.000Z'
  const thread = { threadId: THREAD, title: 't', projectId: null, createdAt: at, updatedAt: at, settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null, parentThreadId: null, runs: [], messages: [], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null }
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [thread] }))
  for (let i = 0; i < 100 && (await link.list()).length < 1; i += 1) await wait(20)

  const dir = mkdtempSync(join(tmpdir(), 'agent-command-failure-'))
  dirs.push(dir)
  const now = (): Date => new Date('2026-11-25T12:00:00.000Z')
  let n = 0
  const journal = createJournal({ store: createMemoryStateStore(), files: createNodeJournalFiles(dir), now, newId: () => `ev-${++n}` })
  const writers = createJournalWriters({ journal, now, warn: () => undefined, subjectOf: () => STORY, inputsOf: () => ({}) })
  const store = new Map<string, AutomationRecord>()
  const deps: DeliveryDeps = {
    holds: async () => true,
    now,
    put: async (id, record) => void store.set(id, record),
    mark: async (id, status, record) => void store.set(id, { ...record, status }),
    warn: () => undefined,
    journal: writers.delivery,
  }
  const deliver = (send: () => Promise<unknown>) => startDelivery(deps, { effect: null, create: () => ({ id: 'cmd-1', record: BASE, payload: { action: ACTION } }), send: async () => { await send(); return 'out' } })
  const deliverMessage = () => deliver(() => link.message(THREAD, { text: 'go', commandId: 'cmd-1', messageId: 'msg-1' }))
  return { link, socket, journal, deliver, deliverMessage }
}

describe('failed delivery events name the agent command (docketship#4256)', () => {
  it('a delivery the agent never answers writes a failed event whose output carries machineId, command and timeoutMs', async () => {
    const r = await rig()
    const out = await r.deliverMessage()
    expect(out.outcome).toBe('failed')
    const events = await r.journal.readThread(THREAD)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'delivery.settle-on-done', outcome: 'failed' })
    expect(events[0]?.output).toMatchObject({ error: `The agent did not reply within ${TIMEOUT_MS} ms`, messageId: null, machineId: MACHINE, command: 'message', timeoutMs: TIMEOUT_MS })
  })

  it('a delivery to a machine whose agent is not connected writes a failed event whose output carries machineId and command', async () => {
    const r = await rig()
    r.socket.close()
    for (let i = 0; i < 100 && r.link.connected().length > 0; i += 1) await wait(20)
    expect(r.link.connected()).toEqual([])
    const out = await r.deliverMessage()
    expect(out.outcome).toBe('failed')
    const events = await r.journal.readThread(THREAD)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'delivery.settle-on-done', outcome: 'failed' })
    expect(events[0]?.output).toMatchObject({ error: `The agent of machine ${MACHINE} is not connected`, machineId: MACHINE, command: 'message' })
    expect(events[0]?.output).not.toHaveProperty('timeoutMs')
  })

  it('a failure that is not an agent command failure leaves output as it was written', async () => {
    const r = await rig()
    const out = await r.deliver(async () => { throw new Error('t3 down') })
    expect(out.outcome).toBe('failed')
    const events = await r.journal.readThread(THREAD)
    expect(events).toHaveLength(1)
    expect(events[0]?.output).toEqual({ error: 't3 down', messageId: null })
  })
})
