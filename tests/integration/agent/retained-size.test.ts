// #2066: how much heap the agent holds for 4,000 threads of 6 messages each: the sent state, then the sent state plus a full resume buffer.
import { appendFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { AgentLinkThread } from '@docketship/contracts'
import { createAgent, type SocketHandlers } from '../../../packages/agent/src/index.js'
import { heapAfterGc, linkThread, mb } from '../../helpers/link-threads.js'

const THREADS = 4000
const BATCHES = 100
const CHANGED_PER_BATCH = 40

describe('agent retained size (#2066)', () => {
  it('reports the heap the sent state and the resume buffer hold', async () => {
    const versions = new Array<number>(THREADS).fill(0)
    // The reader builds fresh thread objects per read, as the SQLite read does; the test keeps none of them.
    const reader = { read: async () => ({ threads: Array.from({ length: THREADS }, (_, i) => linkThread(i, versions[i] ?? 0)) as AgentLinkThread[], problem: null }) }
    let handlers: SocketHandlers | undefined
    let sentBytes = 0
    let sends = 0
    const base = heapAfterGc()
    const agent = createAgent({
      hubUrl: 'ws://unused', machineId: 'm', agentVersion: 't', t3EnvironmentId: null, bootId: 'b', reader, log: () => {},
      commands: { run: async () => ({}) }, pollIntervalMs: 0,
      timers: { setTimeout: () => setTimeout(() => {}, 0), clearTimeout: () => {} },
      createSocket: (_url, h) => { handlers = h; return { send: (data) => { sentBytes += data.length; sends += 1 }, close: () => {} } },
    })
    agent.start()
    handlers?.onOpen()
    await agent.poll()
    const sentState = heapAfterGc() - base
    for (let b = 0; b < BATCHES; b += 1) {
      // The same 40 running threads change in every batch, so each batch holds new versions.
      for (let k = 0; k < CHANGED_PER_BATCH; k += 1) versions[k] = (versions[k] ?? 0) + 1
      await agent.poll()
    }
    const withBuffer = heapAfterGc() - base
    agent.stop()
    const line = `#2066 agent: sent state ${mb(sentState)}; sent state + ${BATCHES}-batch resume buffer ${mb(withBuffer)}; buffer alone ${mb(withBuffer - sentState)}; wire ${mb(sentBytes)}; sends ${sends}`
    if (process.env.MEM_REPORT !== undefined) appendFileSync(process.env.MEM_REPORT, `${line}\n`)
    // Budget after the change: the buffer keeps ids and digests only.
    expect(withBuffer - sentState).toBeLessThan(8 * 1024 * 1024)
  }, 120_000)
})
