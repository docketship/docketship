// Live bug 2026-11-07: Beta's snapshot (31 parts) lost one part on the hub, every later part was dropped as out of order, the machine stayed stale, and each later `changes`
// message made the hub ask for another full snapshot (~1,984 times). The hub's picture of a machine's ledger report also lived only in memory, so a hub restart emptied it.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HubToAgentSchema, type AgentLinkThread, type HubToAgentMessage } from '@docketship/contracts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createAgentLink, createMemoryThreadStore, createStateThreadStore, type AgentLink, type ThreadStore } from '../../../packages/hub/src/index.ts'
import { linkThread } from '../../helpers/link-threads.js'

const TOKEN = 'tok'
const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn()
})

async function rig(store: ThreadStore = createMemoryThreadStore(), options: { clock?: { at: number }; resyncMinMs?: number; log?: (line: string) => void } = {}) {
  const clock = options.clock ?? { at: 0 }
  const link: AgentLink = createAgentLink({ store, timeoutMs: 1000, log: options.log ?? (() => {}), newId: () => 'req', now: () => clock.at, ...(options.resyncMinMs === undefined ? {} : { resyncMinMs: options.resyncMinMs }) })
  const server: Server = createServer()
  link.attach(server, TOKEN)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => {
    link.close()
    return new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const port = (server.address() as AddressInfo).port
  async function connect(machineId: string, bootId = 'b1', registry?: string[]) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    const inbox: HubToAgentMessage[] = []
    ws.on('message', (data) => inbox.push(HubToAgentSchema.parse(JSON.parse(data.toString()))))
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
    const send = (message: object): void => ws.send(JSON.stringify({ v: 1, ...message }))
    send({ kind: 'hello', machineId, agentVersion: 't', t3EnvironmentId: null, bootId, lastSeq: 0, ...(registry === undefined ? {} : { registry }) })
    return { ws, inbox, send }
  }
  return { link, store, connect, clock }
}

async function until(check: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 300; i += 1) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('condition not met')
}
const settle = (ms = 100): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const part = (seq: number, index: number, parts: number, threads: AgentLinkThread[], reason: 'connect' | 'resume-gap' = 'connect') => ({ kind: 'snapshot-part', seq, reason, part: index, parts, threads })
const resumes = (inbox: HubToAgentMessage[]): HubToAgentMessage[] => inbox.filter((m) => m.kind === 'resume')

describe('a snapshot that loses a part recovers by resync', () => {
  it('asks for a fresh snapshot when the store fails on one part, and applies the resent parts', async () => {
    const inner = createMemoryThreadStore()
    let failOnce = true
    const store: ThreadStore = {
      ...inner,
      apply: async (id, change) => {
        if (failOnce && change.threads.some((t) => t.threadId === 'thr-3')) {
          failOnce = false
          throw new Error("Stream isn't writeable")
        }
        return inner.apply(id, change)
      },
    }
    const { link, connect } = await rig(store)
    const peer = await connect('m1')
    await until(async () => (await inner.meta('m1')) !== undefined)
    peer.send(part(1, 0, 3, [linkThread(1)]))
    peer.send(part(1, 1, 3, [linkThread(3)]))
    peer.send(part(1, 2, 3, [linkThread(5)]))
    await until(() => resumes(peer.inbox).length === 1)
    expect(resumes(peer.inbox)[0]).toEqual({ v: 1, kind: 'resume', afterSeq: 0 })
    // The agent answers a resume it cannot serve from its buffer with the whole snapshot again.
    peer.send(part(1, 0, 3, [linkThread(1)], 'resume-gap'))
    peer.send(part(1, 1, 3, [linkThread(3)], 'resume-gap'))
    peer.send(part(1, 2, 3, [linkThread(5)], 'resume-gap'))
    await until(async () => (await link.list()).length === 3 && (await link.list()).every((t) => !t.stale))
    expect((await link.list()).map((t) => t.threadId).sort()).toEqual(['thr-1', 'thr-3', 'thr-5'])
  })

  it('asks for a fresh snapshot when a part skips its predecessor, once however many parts follow', async () => {
    const { connect } = await rig()
    const peer = await connect('m2')
    peer.send(part(1, 0, 6, [linkThread(1)]))
    for (let index = 2; index < 6; index += 1) peer.send(part(1, index, 6, [linkThread(index)]))
    await until(() => resumes(peer.inbox).length >= 1)
    await settle()
    expect(resumes(peer.inbox)).toEqual([{ v: 1, kind: 'resume', afterSeq: 0 }])
  })

  it('asks once for a stale machine however many batches arrive before the snapshot', async () => {
    const { link, connect } = await rig()
    const peer = await connect('m3')
    for (let seq = 2; seq < 52; seq += 1) peer.send({ kind: 'changes', seq, threads: [linkThread(seq)], removedThreadIds: [] })
    await until(() => resumes(peer.inbox).length >= 1)
    await settle(200)
    expect(resumes(peer.inbox)).toHaveLength(1)
    // The resent snapshot lands, then batches apply again.
    peer.send({ kind: 'snapshot', seq: 51, reason: 'resume-gap', threads: [linkThread(1)] })
    await until(async () => (await link.list()).length === 1 && (await link.list())[0]?.stale === false)
    peer.send({ kind: 'changes', seq: 52, threads: [linkThread(2)], removedThreadIds: [] })
    await until(async () => (await link.list()).length === 2)
  })

  it('reassembles a 250-thread snapshot sent as three parts', async () => {
    const { link, connect } = await rig()
    const peer = await connect('m4')
    const all = Array.from({ length: 250 }, (_, i) => linkThread(i, 0, { messages: 1, messageChars: 20 }))
    peer.send(part(1, 0, 3, all.slice(0, 100)))
    peer.send(part(1, 1, 3, all.slice(100, 200)))
    peer.send(part(1, 2, 3, all.slice(200)))
    await until(async () => (await link.list()).length === 250 && (await link.list()).every((t) => !t.stale))
    expect(resumes(peer.inbox)).toHaveLength(0)
  })
})

describe('the hub keeps each machine\'s ledger report across a restart', () => {
  it('serves the report a machine sent from a new link over the same store once it is ready', async () => {
    const state = createMemoryStateStore()
    const first = await rig(createStateThreadStore(state))
    const peer = await first.connect('beta')
    peer.send({ kind: 'registry', registry: ['o/r'], launches: [], adopted: { 'thr-1': 's:1' }, snoozes: [], automation: [{ threadId: 'thr-1', rule: 'settle', key: null, value: null, at: '2026-11-07T10:00:00.000Z' }] })
    await until(() => first.link.reported().some((m) => m.ledger !== undefined))
    // The save is part of handling the message; the second link reads it back.
    await until(async () => (await createStateThreadStore(state).reports()).length === 1)
    const second = createAgentLink({ store: createStateThreadStore(state), timeoutMs: 1000, log: () => {}, newId: () => 'req' })
    cleanup.push(() => second.close())
    await second.ready()
    expect(second.reported()).toEqual(first.link.reported())
    expect(second.reported()[0]?.ledger?.automation).toHaveLength(1)
  })

  it('forgets a machine\'s report with the machine', async () => {
    const store = createStateThreadStore(createMemoryStateStore())
    await store.retain('gone', { bootId: 'b', lastSeq: 0, stale: true })
    await store.saveReport({ machineId: 'gone', registry: [] })
    await store.forget('gone')
    expect(await store.reports()).toEqual([])
  })
})

const changesFrom = (seq: number) => ({ kind: 'changes', seq, threads: [linkThread(seq)], removedThreadIds: [] })

describe('the resync limiter', () => {
  it('asks again when the window ends, though no further message arrives from the stale machine', async () => {
    const { connect, clock } = await rig(createMemoryThreadStore(), { resyncMinMs: 60 })
    const peer = await connect('w1')
    peer.send(changesFrom(2))
    await until(() => resumes(peer.inbox).length === 1)
    peer.send(changesFrom(3))
    await settle(150)
    // The clock has not moved, so the window is still open and the timer waits.
    expect(resumes(peer.inbox)).toHaveLength(1)
    clock.at = 100
    await until(() => resumes(peer.inbox).length === 2)
    await settle(150)
    expect(resumes(peer.inbox)).toHaveLength(2)
  })

  it('retries a resync on a machine that is not stale once the window ends', async () => {
    const { link, connect, clock } = await rig(createMemoryThreadStore(), { resyncMinMs: 60 })
    const peer = await connect('w2')
    peer.send({ kind: 'snapshot', seq: 1, reason: 'connect', threads: [linkThread(1)] })
    await until(async () => (await link.list())[0]?.stale === false)
    peer.send(part(2, 3, 5, [linkThread(2)]))
    await until(() => resumes(peer.inbox).length === 1)
    peer.send(part(2, 4, 5, [linkThread(3)]))
    clock.at = 100
    await until(() => resumes(peer.inbox).length === 2)
  })

  it('clears the wait and the pending timer on a new hello', async () => {
    const { connect, clock } = await rig(createMemoryThreadStore(), { resyncMinMs: 60 })
    const first = await connect('w3', 'b1')
    first.send(changesFrom(2))
    await until(() => resumes(first.inbox).length === 1)
    first.send(changesFrom(3))
    await settle(30)
    const second = await connect('w3', 'b2')
    await until(() => second.ws.readyState === WebSocket.OPEN)
    second.send(changesFrom(2))
    // The new hello cleared the wait: the first batch of the new connection is answered at once, with the clock unmoved.
    await until(() => resumes(second.inbox).length === 1)
    clock.at = 1000
    await settle(200)
    expect(resumes(second.inbox)).toHaveLength(1)
  })

  it('clears the wait and the pending timer when a snapshot completes', async () => {
    const { link, connect, clock } = await rig(createMemoryThreadStore(), { resyncMinMs: 60 })
    const peer = await connect('w4')
    peer.send(changesFrom(2))
    await until(() => resumes(peer.inbox).length === 1)
    peer.send(changesFrom(3))
    await settle(30)
    peer.send({ kind: 'snapshot', seq: 3, reason: 'resume-gap', threads: [linkThread(1)] })
    await until(async () => (await link.list())[0]?.stale === false)
    clock.at = 1000
    await settle(200)
    expect(resumes(peer.inbox)).toHaveLength(1)
    // A later broken snapshot is answered at once.
    clock.at = 1001
    peer.send(part(4, 2, 3, [linkThread(9)]))
    await until(() => resumes(peer.inbox).length === 2)
  })
})

describe('the saved reports', () => {
  it('saves a report again on the next identical report when the first save failed', async () => {
    const inner = createMemoryThreadStore()
    let saves = 0
    const store: ThreadStore = {
      ...inner,
      saveReport: async (next) => {
        saves += 1
        if (saves === 1) throw new Error('store down')
        return inner.saveReport(next)
      },
    }
    const { connect } = await rig(store)
    const peer = await connect('r1')
    const message = { kind: 'registry', registry: ['o/r'] }
    peer.send(message)
    await until(() => saves === 1)
    expect(await inner.reports()).toEqual([])
    peer.send(message)
    await until(async () => (await inner.reports()).length === 1)
  })

  it('saves an identical registry report once, saves a changed one, and stringifies each report once', async () => {
    const inner = createMemoryThreadStore()
    const saved: string[][] = []
    const store: ThreadStore = {
      ...inner,
      saveReport: async (next) => {
        saved.push([...(next.registry ?? [])])
        return inner.saveReport(next)
      },
    }
    const { link, connect } = await rig(store)
    const peer = await connect('d1')
    const registry = Array.from({ length: 20_000 }, (_, i) => `owner/repo-${i}`)
    // The frames are built before the spy starts, so every report-sized stringify the spy sees comes from the hub.
    const frame = (list: string[]): string => JSON.stringify({ v: 1, kind: 'registry', registry: list })
    const same = frame(registry)
    const changed = frame([...registry, 'owner/new'])
    const spy = vi.spyOn(JSON, 'stringify')
    cleanup.push(() => spy.mockRestore())
    const bigStringifies = (): number => spy.mock.results.filter((r) => typeof r.value === 'string' && r.value.length > 100_000).length
    peer.ws.send(same)
    await until(() => saved.length === 1)
    expect(bigStringifies()).toBe(1)
    const version = link.reportedVersion()
    peer.ws.send(same)
    await until(() => bigStringifies() === 2)
    await settle(50)
    expect(saved).toHaveLength(1)
    expect(link.reportedVersion()).toBe(version)
    peer.ws.send(changed)
    await until(() => saved.length === 2)
    expect(saved[1]?.at(-1)).toBe('owner/new')
    expect(link.reportedVersion()).toBe(version + 1)
    expect(bigStringifies()).toBe(3)
  })

  it('saves a machine\'s identical report again after the sweep forgot the machine', async () => {
    const DAY = 24 * 60 * 60_000
    const inner = createMemoryThreadStore()
    let saves = 0
    const store: ThreadStore = { ...inner, saveReport: async (next) => { saves += 1; return inner.saveReport(next) } }
    const { link, connect, clock } = await rig(store)
    const peer = await connect('f1')
    peer.send({ kind: 'registry', registry: ['o/r'] })
    await until(() => saves === 1)
    peer.ws.close()
    // #2884: `connected()` drops a CLOSING socket, but `sweep()` skips the machine until the hub's 'close' handler runs; that handler writes the disconnect time.
    await until(async () => (await inner.meta('f1'))?.disconnectedAt === 0)
    await link.sweep()
    clock.at = 7 * DAY + 1
    await link.sweep()
    expect(link.reported()).toEqual([])
    const again = await connect('f1', 'b2')
    again.send({ kind: 'registry', registry: ['o/r'] })
    await until(() => saves === 2)
  })

  it('saves the report only after the store holds the machine', async () => {
    const inner = createMemoryThreadStore()
    const known: boolean[] = []
    const store: ThreadStore = {
      ...inner,
      saveReport: async (next) => {
        known.push((await inner.meta(next.machineId)) !== undefined)
        return inner.saveReport(next)
      },
    }
    const { connect } = await rig(store)
    await connect('r2', 'b9', ['o/r'])
    await until(() => known.length >= 1)
    expect(known.every(Boolean)).toBe(true)
  })

  it('skips a saved report that does not parse, logs it, and keeps the others', async () => {
    const state = createMemoryStateStore()
    const lines: string[] = []
    const store = createStateThreadStore(state, (line) => lines.push(line))
    await store.saveReport({ machineId: 'good', registry: ['o/r'] })
    await state.putRecords('hub:reports', { bad: { machineId: 'bad', registry: 'not a list' } })
    expect((await store.reports()).map((r) => r.machineId)).toEqual(['good'])
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('bad')
  })

  it('serves, with no reports, when the saved reports cannot be read', async () => {
    const inner = createMemoryThreadStore()
    const lines: string[] = []
    const store: ThreadStore = { ...inner, reports: async () => { throw new Error('store down') } }
    const { link, connect } = await rig(store, { log: (line) => lines.push(line) })
    await link.ready()
    expect(link.reported()).toEqual([])
    expect(lines.some((l) => l.includes('saved reports not loaded'))).toBe(true)
    const peer = await connect('l1')
    peer.send({ kind: 'snapshot', seq: 1, reason: 'connect', threads: [linkThread(1)] })
    await until(async () => (await link.list()).length === 1)
  })

  it('loads the report of a machine the store holds and not the report of one it no longer holds', async () => {
    const store = createStateThreadStore(createMemoryStateStore())
    await store.retain('real', { bootId: 'b', lastSeq: 0, stale: true })
    await store.saveReport({ machineId: 'real', registry: ['o/real'] })
    await store.saveReport({ machineId: 'ghost', registry: ['o/ghost'] })
    const link = createAgentLink({ store, timeoutMs: 1000, log: () => {}, newId: () => 'req' })
    cleanup.push(() => link.close())
    await link.ready()
    expect(link.reported().map((m) => m.machineId)).toEqual(['real'])
  })

  it('drops a machine\'s report when the sweep forgets the machine', async () => {
    const DAY = 24 * 60 * 60_000
    const store = createStateThreadStore(createMemoryStateStore())
    const { link, connect, clock } = await rig(store)
    const peer = await connect('s1')
    peer.send({ kind: 'registry', registry: ['o/r'] })
    await until(async () => (await store.reports()).length === 1)
    peer.ws.close()
    // #2884: the hub's 'close' handler, not `connected()`, ends the connection `sweep()` checks.
    await until(async () => (await store.meta('s1'))?.disconnectedAt === 0)
    await link.sweep()
    clock.at = 7 * DAY + 1
    await link.sweep()
    expect(link.reported()).toEqual([])
    expect(await store.reports()).toEqual([])
  })
})

// docketship#2924: a `hello` waits on the saved reports (`loaded`); a socket that closes in that wait must not end up in `connections`.
describe('a socket that closes while its hello waits on the saved reports', () => {
  function gatedStore(): { store: ThreadStore; inner: ThreadStore; open: () => void } {
    const inner = createMemoryThreadStore()
    let open: () => void = () => {}
    const gate = new Promise<void>((resolve) => { open = resolve })
    const store: ThreadStore = { ...inner, reports: async () => { await gate; return inner.reports() } }
    return { store, inner, open }
  }

  it('is not kept in the connection list, and the sweep records the machine\'s disconnect', async () => {
    const { store, inner, open } = gatedStore()
    const { link, connect, clock } = await rig(store)
    const peer = await connect('g1')
    await settle()
    peer.ws.close()
    await new Promise<void>((resolve) => peer.ws.once('close', () => resolve()))
    await settle()
    open()
    await until(async () => (await inner.meta('g1')) !== undefined)
    clock.at = 5
    await link.sweep()
    expect((await inner.meta('g1'))?.disconnectedAt).toBe(5)
    expect(link.connected()).toEqual([])
  })

  it('does not terminate a live socket that already holds the same machine', async () => {
    const { store, open } = gatedStore()
    const { link, connect } = await rig(store)
    // Both hellos wait on the gate; the first socket stays open, the second closes before the gate opens.
    const live = await connect('g2')
    const second = await connect('g2', 'b2')
    await settle()
    second.ws.close()
    await new Promise<void>((resolve) => second.ws.once('close', () => resolve()))
    await settle()
    const liveClosed = new Promise<void>((resolve) => live.ws.once('close', () => resolve()))
    open()
    await until(() => link.connected().includes('g2'))
    await settle()
    expect(live.ws.readyState).toBe(WebSocket.OPEN)
    expect(link.connected()).toEqual(['g2'])
    live.ws.close()
    await liveClosed
  })
})
