// #2066: the agent reports the threads the hub's rows need, and a resume buffer that holds ids and digests and rebuilds a replayed batch from current state.
import { describe, expect, it } from 'vitest'
import type { AgentLinkThread, AgentToHubMessage } from '@docketship/contracts'
import { createAgent, type SocketHandlers } from '../../../packages/agent/src/index.js'
import { daysAgo, linkThread, NOW_ISO } from '../../helpers/link-threads.js'

type Sent = AgentToHubMessage
async function rig(options: { bufferSize?: number; bufferBytes?: number } = {}) {
  let threads: AgentLinkThread[] = []
  let handlers: SocketHandlers | undefined
  const sent: Sent[] = []
  const agent = createAgent({
    hubUrl: 'ws://unused', machineId: 'm', agentVersion: 't', t3EnvironmentId: null, bootId: 'b', log: () => {},
    reader: { read: async () => ({ threads, problem: null }) },
    commands: { run: async () => ({}) },
    pollIntervalMs: 0,
    timers: { setTimeout: () => setTimeout(() => {}, 0), clearTimeout: () => {} },
    createSocket: (_url, h) => { handlers = h; return { send: (data) => { sent.push(JSON.parse(data) as Sent) }, close: () => {} } },
    ...options,
  })
  agent.start()
  return {
    sent,
    set: (next: AgentLinkThread[]) => { threads = next },
    connect: async () => { handlers?.onOpen(); await agent.poll() },
    poll: () => agent.poll(),
    resume: async (afterSeq: number) => { handlers?.onMessage(JSON.stringify({ v: 1, kind: 'resume', afterSeq })); await agent.poll() },
    of: <K extends Sent['kind']>(kind: K) => sent.filter((m): m is Extract<Sent, { kind: K }> => m.kind === kind),
  }
}
const ids = (list: readonly AgentLinkThread[]): string[] => list.map((t) => t.threadId).sort()

describe('what the agent reports (#2066)', () => {
  it('reports every thread the reader returns, deleted ones included, whatever its age (the reader holds the bridge window)', async () => {
    const r = await rig()
    r.set([
      linkThread(1, 0, { updatedAt: daysAgo(1) }),
      linkThread(2, 0, { updatedAt: daysAgo(40) }), // an old dk. or open thread the bridge keeps
      linkThread(3, 0, { updatedAt: daysAgo(40), runStatus: 'running' }),
      linkThread(4, 0, { updatedAt: daysAgo(40), openUserInput: true }),
      linkThread(5, 0, { updatedAt: '' as string }), // an unparseable updatedAt is kept too
      linkThread(6, 0, { deletedAt: NOW_ISO }),
    ])
    await r.connect()
    expect(ids(r.of('snapshot')[0]?.threads ?? [])).toEqual(['thr-1', 'thr-2', 'thr-3', 'thr-4', 'thr-5', 'thr-6'])
  })

  it('reports a held thread that dropped out of the read once as removed, and a never-held one not at all', async () => {
    const r = await rig()
    r.set([linkThread(1), linkThread(2)])
    await r.connect()
    r.set([linkThread(2)])
    await r.poll()
    await r.poll()
    const changes = r.of('changes')
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({ threads: [], removedThreadIds: ['thr-1'] })
  })
})

describe('the resume buffer (#2066)', () => {
  it('replays every thread changed after afterSeq, each in its current version', async () => {
    const r = await rig()
    r.set([linkThread(1), linkThread(2), linkThread(3)])
    await r.connect() // seq 1
    r.set([linkThread(1, 1), linkThread(2), linkThread(3)])
    await r.poll() // seq 2: thr-1 v1
    r.set([linkThread(1, 2), linkThread(2, 1), linkThread(3)])
    await r.poll() // seq 3: thr-1 v2, thr-2 v1
    r.set([linkThread(1, 3), linkThread(2, 1), linkThread(3, 1)])
    await r.poll() // seq 4: thr-1 v3, thr-3 v1
    const from = r.sent.length
    await r.resume(1)
    const replay = r.sent.slice(from).filter((m) => m.kind === 'changes')
    expect(replay.map((m) => m.seq)).toEqual([2, 3, 4])
    const delivered = new Map<string, string>()
    for (const batch of replay) for (const t of batch.threads) delivered.set(t.threadId, t.messages[0]?.text ?? '')
    expect([...delivered.keys()].sort()).toEqual(['thr-1', 'thr-2', 'thr-3'])
    // Every replayed copy is the current version: thr-1 v3, thr-2 v1, thr-3 v1.
    expect(replay[0]?.threads[0]?.messages[0]?.text).toContain('version 3')
    expect(replay[1]?.threads.map((t) => t.messages[0]?.text.includes(`version ${t.threadId === 'thr-1' ? 3 : 1}`))).toEqual([true, true])
    expect(replay[2]?.threads.map((t) => t.threadId).sort()).toEqual(['thr-1', 'thr-3'])
  })

  it('replays a thread removed since as removed, and keeps the batch removal', async () => {
    const r = await rig()
    r.set([linkThread(1), linkThread(2)])
    await r.connect()
    r.set([linkThread(1, 1), linkThread(2)])
    await r.poll() // seq 2
    r.set([linkThread(2, 1)])
    await r.poll() // seq 3: thr-1 removed, thr-2 v1
    const from = r.sent.length
    await r.resume(1)
    const replay = r.sent.slice(from).filter((m) => m.kind === 'changes')
    expect(replay[0]).toMatchObject({ seq: 2, threads: [], removedThreadIds: ['thr-1'] })
    expect(replay[1]).toMatchObject({ seq: 3, removedThreadIds: ['thr-1'] })
    expect(replay[1]?.threads.map((t) => t.threadId)).toEqual(['thr-2'])
  })

  it('answers a resume older than the count cap with a resume-gap snapshot', async () => {
    const r = await rig({ bufferSize: 2 })
    r.set([linkThread(1)])
    await r.connect()
    for (let v = 1; v <= 3; v += 1) { r.set([linkThread(1, v)]); await r.poll() }
    const from = r.sent.length
    await r.resume(1)
    expect(r.sent.slice(from).find((m) => m.kind === 'snapshot')).toMatchObject({ reason: 'resume-gap', seq: 4 })
  })

  it('drops the oldest batches past the held-bytes cap', async () => {
    // Each batch of 20 changed threads holds 20 ids and digests; 2,000 bytes holds fewer than 5 of them.
    const r = await rig({ bufferBytes: 2000 })
    const base = Array.from({ length: 20 }, (_, i) => linkThread(i))
    r.set(base)
    await r.connect()
    for (let v = 1; v <= 5; v += 1) { r.set(base.map((_, i) => linkThread(i, v))); await r.poll() }
    const from = r.sent.length
    await r.resume(1)
    expect(r.sent.slice(from).find((m) => m.kind === 'snapshot')).toMatchObject({ reason: 'resume-gap', seq: 6 })
    const fromNear = r.sent.length
    await r.resume(5)
    expect(r.sent.slice(fromNear).filter((m) => m.kind === 'changes').map((m) => m.seq)).toEqual([6])
  })
})
