// docketship#350: `docketship server-stop` over real child processes. The clock, the hub answers and the detached start are fakes; `ps` and the signal are real.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { nodeServerStopPorts } from '../../src/adapters/server-stop.ts'
import { nodeEnv } from '../../src/adapters/node.ts'
import { serverStopMain, watchServers, type ServerStopPorts, type ThreadState } from '../../src/cli/commands/server-stop-cli.ts'
import type { ServerStopSetting } from '../../src/core/server-stop.ts'

const MIN = 60_000
const T0 = Date.parse('2026-12-23T12:00:00.000Z')
const quiet = (pinned: boolean): ThreadState => ({ pinned, runs: [{ status: 'completed', requestedAt: new Date(T0).toISOString() }] })
const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

function server(): ChildProcess & { pid: number } {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  cleanups.push(() => void child.kill('SIGKILL'))
  if (child.pid === undefined) throw new Error('the child did not start')
  return child as ChildProcess & { pid: number }
}
const exited = (child: ChildProcess): Promise<NodeJS.Signals | null> => new Promise((resolve) => { child.once('exit', (_code, signal) => resolve(signal)) })

class Halt extends Error {}

/** Ports whose clock moves by each sleep. `at` changes the world at a minute; the watcher is halted after `until` minutes. */
function rig(opts: { until: number; setting?: ServerStopSetting; thread?: (minute: number) => ThreadState | null }) {
  const dir = mkdtempSync(join(tmpdir(), 'server-stop-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const clock = { at: T0 }
  const stopped: number[] = []
  const spawned: string[] = []
  const real = nodeServerStopPorts(nodeEnv(), '/unused/cli.js', { state: join(dir, 'state'), keep: join(dir, 'keep') })
  const ports: ServerStopPorts = {
    ...real,
    now: () => clock.at,
    sleep: async (ms) => {
      clock.at += ms
      if (clock.at - T0 > opts.until * MIN) throw new Halt()
    },
    threadId: () => 'mcp:launch:abc',
    stop: (pid) => { stopped.push(pid); real.stop(pid) },
    setting: async () => opts.setting ?? { minutes: 15, pinnedHours: null },
    thread: async () => (opts.thread ?? (() => quiet(false)))((clock.at - T0) / MIN),
    spawnWatcher: (path) => { spawned.push(path); return 4242 },
  }
  const watch = async (pid: number, identity?: string) => ({ threadId: 'mcp:launch:abc', armedAt: T0, servers: [{ pid, identity: identity ?? (await real.identity(pid)) ?? '' }] })
  return { dir, clock, ports, stopped, spawned, watch }
}

describe('watchServers', () => {
  it('stops the server of an unpinned thread after 15 quiet minutes', async () => {
    const child = server()
    const r = rig({ until: 60 })
    const gone = exited(child)
    expect(await watchServers(await r.watch(child.pid), r.ports)).toEqual([child.pid])
    expect(await gone).toBe('SIGTERM')
    expect((r.clock.at - T0) / MIN).toBe(15)
  })

  it('leaves the server of a pinned thread running, and stops it on the ordinary limit once the thread is unpinned', async () => {
    const child = server()
    const pinned = rig({ until: 300, thread: () => quiet(true) })
    await expect(watchServers(await pinned.watch(child.pid), pinned.ports)).rejects.toBeInstanceOf(Halt)
    expect(pinned.stopped).toEqual([])
    const unpinned = rig({ until: 300, thread: (minute) => quiet(minute < 200) })
    expect(await watchServers(await unpinned.watch(child.pid), unpinned.ports)).toEqual([child.pid])
    expect((unpinned.clock.at - T0) / MIN).toBe(200)
  })

  it('stops a pinned thread\'s server on the pinned limit the owner set', async () => {
    const child = server()
    const r = rig({ until: 300, setting: { minutes: 15, pinnedHours: 2 }, thread: () => quiet(true) })
    await watchServers(await r.watch(child.pid), r.ports)
    expect((r.clock.at - T0) / MIN).toBe(120)
  })

  it('counts no time while the thread works', async () => {
    const child = server()
    const r = rig({ until: 300, thread: (minute) => (minute <= 40 ? { pinned: false, runs: [{ status: 'running', requestedAt: new Date(T0).toISOString() }] } : quiet(false)) })
    await watchServers(await r.watch(child.pid), r.ports)
    expect((r.clock.at - T0) / MIN).toBe(55)
  })

  it('stops nothing while the hub does not answer, or before the hub has ever listed the thread', async () => {
    const child = server()
    const down = rig({ until: 90, thread: () => { throw new Error('the hub is not reachable') } })
    await expect(watchServers(await down.watch(child.pid), down.ports)).rejects.toBeInstanceOf(Halt)
    const unlisted = rig({ until: 90, thread: () => null })
    await expect(watchServers(await unlisted.watch(child.pid), unlisted.ports)).rejects.toBeInstanceOf(Halt)
    expect([...down.stopped, ...unlisted.stopped]).toEqual([])
  })

  it('keeps the last known pin when the hub stops listing the thread', async () => {
    const child = server()
    const r = rig({ until: 90, thread: (minute) => (minute < 5 ? quiet(true) : null) })
    await expect(watchServers(await r.watch(child.pid), r.ports)).rejects.toBeInstanceOf(Halt)
  })

  it('leaves a pid alone when another process has it now', async () => {
    const child = server()
    const r = rig({ until: 60 })
    expect(await watchServers(await r.watch(child.pid, 'Tue Dec 22 09:00:00 2026 node other.js'), r.ports)).toEqual([])
    expect(r.stopped).toEqual([])
  })
})

describe('docketship server-stop', () => {
  const io = () => {
    const lines = { out: '', err: '' }
    return { lines, out: (text: string) => void (lines.out += text), err: (text: string) => void (lines.err += text) }
  }

  it('arms a watcher for the calling thread, lists the pids for the session reaper, and names the limits', async () => {
    const child = server()
    const r = rig({ until: 60 })
    const out = io()
    expect(await serverStopMain(['--pid', String(child.pid)], out, r.ports)).toBe(0)
    expect(out.lines.out).toBe(`Watching pid ${child.pid} (watcher pid 4242). Stops after 15 quiet minutes, never while the thread is pinned.\n`)
    expect(JSON.parse(readFileSync(r.spawned[0]!, 'utf8'))).toMatchObject({ threadId: 'mcp:launch:abc', armedAt: T0, servers: [{ pid: child.pid }] })
    const [keep] = readdirSync(join(r.dir, 'keep'))
    expect(readFileSync(join(r.dir, 'keep', keep!), 'utf8')).toBe(`${child.pid}\n4242\n`)
    expect(await serverStopMain(['--watch', r.spawned[0]!], out, r.ports)).toBe(0)
    expect(existsSync(r.spawned[0]!)).toBe(false)
    expect(readdirSync(join(r.dir, 'keep'))).toEqual([])
  })

  it('arms nothing without a pid, for a pid no process has, or with no thread', async () => {
    const r = rig({ until: 60 })
    expect(await serverStopMain([], io(), r.ports)).toBe(2)
    expect(await serverStopMain(['--pid', '1'], io(), r.ports)).toBe(2)
    expect(await serverStopMain(['--pid', '99999999'], io(), r.ports)).toBe(1)
    expect(await serverStopMain(['--pid', String(process.pid)], io(), { ...r.ports, threadId: () => undefined })).toBe(2)
    expect(r.spawned).toEqual([])
  })
})
