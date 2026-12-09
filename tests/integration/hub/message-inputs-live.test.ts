// docketship#2428: `hub serve --allow-commands` builds the message class. serve-live supplies the wake text and the nudge switch (`messageInputsOf`); the hub itself reads
// a wake receipt through the agent holding the thread (the `receipt` command). Every dependency is a fake: a memory store, a raw WebSocket agent, a gh that answers nothing.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { createAgentLink, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { messageInputsOf } from '../../../packages/hub/src/message-inputs-live.ts'
import { startHubServer } from '../../../packages/hub/src/serve.ts'
import { REGISTERED_RUNNERS, createHubOwnerLeases, type AutomationClass } from '../../../packages/core/src/automation-owner.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { tmpDir } from '../../helpers/tmp.js'
import { openHubStore } from '../../../src/adapters/hub-store.ts'

const TOKEN = 'test-hub-token'
const gh = { run: async () => ({ stdout: '', stderr: '' }) }
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const PR = { repo: 'acme/app', url: 'https://github.com/acme/app/pull/7' }

describe('messageInputsOf (#2428)', () => {
  it('renders the default Wake with the PR url and the Merge line, and sends no ending nudge', async () => {
    const inputs = messageInputsOf({ personalDir: join(tmpDir(), 'none'), gh, warn: () => undefined })
    const text = await inputs.wakeText({ subject: 'story:acme/app#7', pr: PR, event: 'checks passed', title: 'Story 7', merge: 'merge: true' })
    expect(text).toContain('checks passed')
    expect(text).toContain(PR.url)
    expect(text.split('\n')[1]).toBe('Merge: merge: true')
    expect(inputs.endingNudges).toBe(false)
  })

  it('renders a personal wake template over the packaged default', async () => {
    const personalDir = tmpDir()
    mkdirSync(personalDir, { recursive: true })
    writeFileSync(join(personalDir, 'wake.md'), 'PERSONAL WAKE {{event}} {{prUrl}}\n')
    const inputs = messageInputsOf({ personalDir, gh, warn: () => undefined })
    const text = await inputs.wakeText({ subject: 'story:acme/app#7', pr: PR, event: 'merged', title: 'Story 7' })
    expect(text).toContain('PERSONAL WAKE merged https://github.com/acme/app/pull/7')
  })
})

/** A raw agent that serves `receipt` as `receipts` says and records the commands it got. */
async function link(options: { kinds: string[]; receipts: Record<string, string> }) {
  const hub = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 2000, log: () => undefined, newId: (() => { let n = 0; return () => `req-${++n}` })() })
  const server: Server = createServer()
  hub.attach(server, TOKEN)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  cleanups.push(() => { socket.terminate(); hub.close(); server.close() })
  await new Promise((resolve) => socket.once('open', resolve))
  const got: Array<Record<string, unknown>> = []
  socket.on('message', (data) => {
    const sent = JSON.parse(String(data)) as Record<string, unknown>
    got.push(sent)
    if (sent.kind !== 'receipt') return
    const held = options.receipts[String(sent.messageId)]
    socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: sent.requestId, ok: true, result: { receipt: held ?? null } }))
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: 'env-1', bootId: 'b', lastSeq: 0, commandKinds: options.kinds }))
  const thread = { threadId: 'thr-a', title: 't', projectId: 'p', createdAt: '2026-11-06T11:58:00.000Z', updatedAt: '2026-11-06T11:59:00.000Z', settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null, parentThreadId: null, runs: [], messages: [], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null }
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [thread] }))
  for (let attempt = 0; attempt < 100 && (await hub.list()).length < 1; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
  return { hub, got }
}

describe('agent link receipt (#2428)', () => {
  it('asks the agent holding the thread and returns the message id it holds, or null', async () => {
    const { hub, got } = await link({ kinds: ['receipt'], receipts: { m1: 'm1' } })
    expect(await hub.receipt('thr-a', 'm1')).toBe('m1')
    expect(await hub.receipt('thr-a', 'm2')).toBeNull()
    expect(got.filter((m) => m.kind === 'receipt')).toMatchObject([{ threadId: 'thr-a', messageId: 'm1' }, { threadId: 'thr-a', messageId: 'm2' }])
  })

  it('throws, and sends nothing, when the agent does not serve receipt', async () => {
    const { hub, got } = await link({ kinds: ['stop-wakes'], receipts: { m1: 'm1' } })
    await expect(hub.receipt('thr-a', 'm1')).rejects.toThrow(/receipt/)
    expect(got.some((m) => m.kind === 'receipt')).toBe(false)
  })

  it('throws for a thread no agent holds', async () => {
    const { hub } = await link({ kinds: ['receipt'], receipts: {} })
    await expect(hub.receipt('thr-zzz', 'm1')).rejects.toThrow(/thr-zzz/)
  })
})

describe('hub serve with serve-live\'s message inputs (#2428)', () => {
  it('builds the message class and takes automation:owner:message', async () => {
    const raw = createMemoryStateStore()
    const built = new Set<AutomationClass>()
    const hub = await startHubServer({
      port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [], log: () => undefined, hubStore: openHubStore({ path: ':memory:' }),
      allowCommands: true, gh, automationOwner: { holds: async () => false }, builtRunners: built,
      messageInputs: messageInputsOf({ personalDir: join(tmpDir(), 'none'), gh, warn: () => undefined }),
    })
    cleanups.push(() => hub.stop())
    expect(built.has('message')).toBe(true)
    const leases = createHubOwnerLeases({ store: raw, holder: 'hub', classes: ['message'], runners: REGISTERED_RUNNERS, canRun: (cls) => built.has(cls) })
    expect((await leases.tick()).held).toEqual(['message'])
    expect(await raw.get('automation:owner:message')).toBeDefined()
  })

  it('leaves the class unbuilt when the caller supplies no message inputs', async () => {
    const built = new Set<AutomationClass>()
    const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: createMemoryStateStore(), repos: () => [], log: () => undefined, allowCommands: true, gh, automationOwner: { holds: async () => false }, builtRunners: built })
    cleanups.push(() => hub.stop())
    expect(built.has('message')).toBe(false)
  })
})
