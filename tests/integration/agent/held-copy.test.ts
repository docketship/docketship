// #2793: the reader keeps its newest read and hands back fresh objects after every full read (every 5 minutes on a live agent). A replica's heap
// snapshot held 6,380 thread objects for 3,191 threads: the reader's newest copy, and the agent's `held` copy from the read where each thread last changed.
// The agent now keeps the reader's newest object for every thread, so one copy stays; every reader of `held` decides as before.
import { describe, expect, it } from 'vitest'
import type { AgentLinkThread, AgentToHubMessage } from '@docketship/contracts'
import { createAgent, type SocketHandlers } from '../../../packages/agent/src/index.js'
import { heapAfterGc, linkThread, mb } from '../../helpers/link-threads.js'

type Sent = AgentToHubMessage

/** A reader like the real one: each read builds fresh objects from the versions, and the reader keeps its newest read. */
function rig() {
  const versions: number[] = []
  let latest: AgentLinkThread[] = []
  let handlers: SocketHandlers | undefined
  const sent: Sent[] = []
  const commandHeld: Array<ReadonlyMap<string, AgentLinkThread>> = []
  const agent = createAgent({
    hubUrl: 'ws://unused', machineId: 'm', agentVersion: 't', t3EnvironmentId: null, bootId: 'b', log: () => {},
    reader: {
      read: async () => {
        latest = versions.map((v, i) => linkThread(i, v))
        return { threads: latest, problem: null }
      },
    },
    commands: {
      run: async (_command, held) => {
        commandHeld.push(held)
        return {}
      },
    },
    pollIntervalMs: 0,
    timers: { setTimeout: () => setTimeout(() => {}, 0), clearTimeout: () => {} },
    createSocket: (_url, h) => {
      handlers = h
      return { send: (data) => void sent.push(JSON.parse(data) as Sent), close: () => {} }
    },
  })
  agent.start()
  return {
    sent,
    commandHeld,
    latest: () => latest,
    threads: (count: number) => versions.splice(0, versions.length, ...new Array<number>(count).fill(0)),
    bump: (index: number) => { versions[index] = (versions[index] ?? 0) + 1 },
    // `sync` waits on the agent's queue and reads nothing (no registry or ledger), so a connect is the one read of the connect snapshot.
    connect: async () => { handlers?.onOpen(); await agent.sync() },
    poll: () => agent.poll(),
    hub: async (message: Record<string, unknown>) => { handlers?.onMessage(JSON.stringify(message)); await agent.poll() },
    stop: () => agent.stop(),
    of: <K extends Sent['kind']>(kind: K) => sent.filter((m): m is Extract<Sent, { kind: K }> => m.kind === kind),
  }
}

const byId = (threads: readonly AgentLinkThread[]): Map<string, string> => new Map(threads.map((t) => [t.threadId, JSON.stringify(t)]))
const settle = (requestId: string) => ({ v: 1, kind: 'settle', requestId, threadId: 'thr-0' })

describe('the agent holds one copy of each thread (#2793)', () => {
  it('keeps the reader\'s newest object for a thread a read did not change', async () => {
    const r = rig()
    r.threads(3)
    await r.connect()
    await r.poll()
    await r.hub(settle('req-1'))
    const held = r.commandHeld[0]
    expect([...(held?.keys() ?? [])].sort()).toEqual(['thr-0', 'thr-1', 'thr-2'])
    for (const thread of r.latest()) expect(held?.get(thread.threadId)).toBe(thread)
    r.stop()
  })

  it('holds the heap of one copy after a full re-read, not two', async () => {
    const THREADS = 3000
    const r = rig()
    r.threads(THREADS)
    const base = heapAfterGc()
    await r.connect()
    r.sent.length = 0
    const oneCopy = heapAfterGc() - base
    await r.poll()
    const afterReread = heapAfterGc() - base
    r.stop()
    // A second copy of every thread would double the heap the connect left.
    expect(afterReread, `one copy ${mb(oneCopy)}, after a re-read ${mb(afterReread)}`).toBeLessThan(oneCopy * 1.25)
  }, 60_000)
})

describe('every reader of the held threads decides as before (#2793)', () => {
  it('poll: a re-read that changed nothing sends no changes, and a later change sends that thread alone', async () => {
    const r = rig()
    r.threads(3)
    await r.connect()
    await r.poll()
    expect(r.of('changes')).toHaveLength(0)
    r.bump(1)
    await r.poll()
    expect(r.of('changes').map((m) => m.threads.map((t) => t.threadId))).toEqual([['thr-1']])
    r.stop()
  })

  it('snapshot: a resume gap after a re-read sends the same threads as the connect snapshot', async () => {
    const r = rig()
    r.threads(3)
    await r.connect()
    const connect = r.of('snapshot')[0]?.threads ?? []
    await r.poll()
    await r.hub({ v: 1, kind: 'resume', afterSeq: 99 })
    const gap = r.of('snapshot')[1]
    expect(gap?.reason).toBe('resume-gap')
    expect(byId(gap?.threads ?? [])).toEqual(byId(connect))
    r.stop()
  })

  it('replay: a resume after re-reads replays each changed thread in its current version', async () => {
    const r = rig()
    r.threads(3)
    await r.connect() // seq 1
    r.bump(0)
    await r.poll() // seq 2: thr-0 v1
    await r.poll() // a re-read that changed nothing
    const from = r.sent.length
    await r.hub({ v: 1, kind: 'resume', afterSeq: 1 })
    const replay = r.sent.slice(from).filter((m): m is Extract<Sent, { kind: 'changes' }> => m.kind === 'changes')
    expect(replay.map((m) => m.seq)).toEqual([2])
    expect(replay[0]?.threads.map((t) => JSON.stringify(t))).toEqual([JSON.stringify(linkThread(0, 1))])
    r.stop()
  })

  it('commands: the threads a command reads are the same before and after a re-read', async () => {
    const r = rig()
    r.threads(3)
    await r.connect()
    await r.hub(settle('req-before'))
    const before = new Map([...(r.commandHeld[0] ?? new Map<string, AgentLinkThread>())].map(([id, t]) => [id, JSON.stringify(t)]))
    await r.poll()
    await r.hub(settle('req-after'))
    const after = new Map([...(r.commandHeld[1] ?? new Map<string, AgentLinkThread>())].map(([id, t]) => [id, JSON.stringify(t)]))
    expect(after).toEqual(before)
    r.stop()
  })
})
