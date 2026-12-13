// #3586: `scripts/profile-hub.ts` records a CPU profile of the running hub and summarizes it; the HUBLOAD stories measure a burst with it. The summary is the tested part: busy time leaves out
// `(idle)`, a frame's inclusive time counts each sample once however deep the frame repeats, and a `--frame` pattern reports how many separate runs it had and their total.
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { record, summarizeProfile, type CpuProfile } from '../../scripts/profile-hub.ts'

const frame = (functionName: string, url = '', lineNumber = 0) => ({ functionName, url, lineNumber })

/** root > (idle); root > tick > readSet > listLedger; root > spawn (native). Samples 1 ms apart. */
const PROFILE: CpuProfile = {
  startTime: 0,
  endTime: 10_000,
  nodes: [
    { id: 1, callFrame: frame('(root)'), children: [2, 3, 6] },
    { id: 2, callFrame: frame('(idle)') },
    { id: 3, callFrame: frame('tick', 'file:///dist/serve-live.js', 9), children: [4] },
    { id: 4, callFrame: frame('readSet', 'file:///dist/chunk-A.js', 41), children: [5] },
    { id: 5, callFrame: frame('listLedger', 'file:///dist/serve-live.js', 674) },
    { id: 6, callFrame: frame('spawn') },
  ],
  // idle, readSet, listLedger, listLedger, idle, idle, spawn, spawn, idle, readSet
  samples: [2, 4, 5, 5, 2, 2, 6, 6, 2, 4],
  timeDeltas: [0, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000],
}

describe('summarizeProfile', () => {
  it('counts busy time without (idle), and inclusive and self time per frame', () => {
    const summary = summarizeProfile(PROFILE, [])
    expect(summary.seconds).toBe(0.01)
    // Each sample lasts until the next one: the last sample has no next, so it counts 0.
    expect(summary.busyMs).toBe(5)
    expect(summary.inclusive).toContainEqual({ frame: 'readSet chunk-A.js:42', ms: 3 })
    expect(summary.inclusive).toContainEqual({ frame: 'tick serve-live.js:10', ms: 3 })
    expect(summary.self).toContainEqual({ frame: 'listLedger serve-live.js:675', ms: 2 })
    expect(summary.self[0]).toEqual({ frame: 'listLedger serve-live.js:675', ms: 2 })
    expect(summary.self).toContainEqual({ frame: 'spawn', ms: 2 })
  })

  it('reports each --frame pattern as separate runs and their total', () => {
    const summary = summarizeProfile(PROFILE, ['^readSet ', '^spawn$', '^nothing'])
    expect(summary.frames).toEqual([
      { pattern: '^readSet ', runs: 2, ms: 3 },
      { pattern: '^spawn$', runs: 1, ms: 2 },
      { pattern: '^nothing', runs: 0, ms: 0 },
    ])
  })
})

/** A fake inspector on a free port: `/json/list` names its socket, and the socket answers every method but `Profiler.stop`, where it closes. */
async function closingInspector(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((request, response) => {
    const { port } = server.address() as AddressInfo
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(request.url === '/json/list' ? [{ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/fake` }] : []))
  })
  const sockets = new WebSocketServer({ server })
  sockets.on('connection', (socket) => {
    socket.on('message', (data) => {
      const { id, method } = JSON.parse(String(data)) as { id: number; method: string }
      if (method === 'Profiler.stop') socket.terminate()
      else socket.send(JSON.stringify({ id, result: {} }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      sockets.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** A fake inspector like Node's: every socket answers, and `Runtime.evaluate` of `inspector.close()` disconnects all sockets of the process, not only the caller's. */
async function sharedInspector(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((request, response) => {
    const { port } = server.address() as AddressInfo
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(request.url === '/json/list' ? [{ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/fake` }] : []))
  })
  const sockets = new WebSocketServer({ server })
  sockets.on('connection', (socket) => {
    socket.on('message', (data) => {
      const { id, method, params } = JSON.parse(String(data)) as { id: number; method: string; params?: { expression?: string } }
      if (method === 'Runtime.evaluate' && params?.expression?.includes("inspector').close()") === true) {
        for (const other of sockets.clients) other.terminate()
      } else socket.send(JSON.stringify({ id, result: method === 'Profiler.stop' ? { profile: PROFILE } : {} }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      sockets.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe('record', () => {
  // #156: the done-check run of the `cmd:` item failed with close code 1005 because CPU-106 and CPU-155 profiled the same hub at the same time, and the run that ended first closed the inspector under the other.
  it('leaves the inspector open while another run on the same pid still records', async () => {
    const inspector = await sharedInspector()
    const lockDir = mkdtempSync(join(tmpdir(), 'profile-hub-test-'))
    try {
      const options = { port: inspector.port, signal: () => {}, lockDir }
      const [short, long] = await Promise.all([record(4242, 0.05, options), record(4242, 0.6, options)])
      expect(short.samples.length).toBe(PROFILE.samples.length)
      expect(long.samples.length).toBe(PROFILE.samples.length)
    } finally {
      await inspector.close()
      rmSync(lockDir, { recursive: true, force: true })
    }
  }, 10_000)

  // #156: a 300 s run waited on a `Profiler.stop` reply over a socket that had closed, so the event loop emptied and Node exited 13 with no message.
  it('fails naming the closed inspector when the socket closes before Profiler.stop answers', async () => {
    const inspector = await closingInspector()
    try {
      await expect(record(4242, 0.01, { port: inspector.port, signal: () => {}, lockDir: mkdtempSync(join(tmpdir(), 'profile-hub-test-')) })).rejects.toThrow(/inspector of pid 4242 closed its socket .*Profiler\.stop/)
    } finally {
      await inspector.close()
    }
  }, 5_000)
})
