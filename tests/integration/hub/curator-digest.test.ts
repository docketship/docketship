// docketship#4221 (reqts/lessons.md § Curator, step 1): the hub's `digest(threadId)` asks the agent that holds the thread, over the agent link, for the thread's digest and returns that string. An agent that is gone
// or does not serve `digest` makes it throw, and the curator (#4072) then leaves the run `pending`. The agent is a raw WebSocket that answers as the test says. No test touches the network, `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { createAgentLink, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createCurator } from '../../../packages/hub/src/curator.ts'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { tmpDir } from '../../helpers/tmp.ts'

const TOKEN = 'test-token'
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

/** A raw agent that serves `digest` as `digests` says (by thread id), and records the commands it got. */
async function link(options: { kinds: string[]; digests: Record<string, string> }) {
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
    if (sent.kind !== 'digest') return
    socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: sent.requestId, ok: true, result: { digest: options.digests[String(sent.threadId)] ?? '' } }))
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: 'env-1', bootId: 'b', lastSeq: 0, commandKinds: options.kinds }))
  const thread = { threadId: 'thr-a', title: 't', projectId: 'p', createdAt: '2026-11-06T11:58:00.000Z', updatedAt: '2026-11-06T11:59:00.000Z', settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null, parentThreadId: null, runs: [], messages: [], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null }
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [thread] }))
  for (let attempt = 0; attempt < 100 && (await hub.list()).length < 1; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
  return { hub, got, socket }
}

describe('agent link digest (#4221)', () => {
  it('asks the agent holding the thread and returns the string it answers, an empty one included', async () => {
    const { hub, got } = await link({ kinds: ['digest'], digests: { 'thr-a': 'user: use pnpm' } })
    expect(await hub.digest('thr-a')).toBe('user: use pnpm')
    expect(got.filter((m) => m.kind === 'digest')).toMatchObject([{ threadId: 'thr-a' }])
    const quiet = await link({ kinds: ['digest'], digests: {} })
    expect(await quiet.hub.digest('thr-a')).toBe('')
  })

  it('throws, and sends nothing, when the agent does not serve digest', async () => {
    const { hub, got } = await link({ kinds: ['stop-wakes'], digests: { 'thr-a': 'x' } })
    await expect(hub.digest('thr-a')).rejects.toThrow(/digest/)
    expect(got.some((m) => m.kind === 'digest')).toBe(false)
  })

  it('throws for a thread no agent holds', async () => {
    const { hub } = await link({ kinds: ['digest'], digests: {} })
    await expect(hub.digest('thr-zzz')).rejects.toThrow(/thr-zzz/)
  })

  it('throws when the agent is offline, and the curator then leaves the run pending', async () => {
    const { hub, socket } = await link({ kinds: ['digest'], digests: { 'thr-a': 'user: use pnpm' } })
    const store = openHubStore({ path: join(tmpDir('curator-digest-'), 'hub.db') })
    const curator = createCurator({
      curator: async () => { throw new Error('the model is not called for an unreachable digest') },
      digest: (threadId) => hub.digest(threadId),
      facts: async () => ({ repo: 'acme/app', reviewComments: [], failingChecks: [], carried: [] }),
      lessons: store.lessons, runs: store.curator, now: () => 1_700_000_000_000, warn: () => undefined,
    })
    socket.terminate()
    for (let attempt = 0; attempt < 100 && hub.connected().length > 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
    await expect(hub.digest('thr-a')).rejects.toThrow()
    expect(await curator.onSettled('thr-a')).toBeUndefined()
    expect(store.curator.get('thr-a')?.state).toBe('pending')
  })
})
