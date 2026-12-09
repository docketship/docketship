// #2066: a poll costs work and garbage in proportion to the threads that changed, not to every thread in the window. The agent re-mapped and re-serialised all of them on every db-watch signal.
import { describe, expect, it } from 'vitest'
import type { AgentLinkThread } from '@docketship/contracts'
import { createAgent, createT3ThreadReader, type SocketHandlers } from '../../../packages/agent/src/index.js'
import { linkThread } from '../../helpers/link-threads.js'
import { createFixture, T1, T2 } from './agent-fixture.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')

describe('what a poll costs (#2066)', () => {
  it('the reader hands back the same thread object for a thread whose facts did not change', async () => {
    const fx = createFixture()
    try {
      // thr-a was last updated an hour before the newest thread, so the delta read does not query it again.
      fx.thread('thr-a', '2026-10-09T10:00:00.000Z')
      fx.message('thr-a', 'user', T1, 'hello')
      fx.thread('thr-b', T1)
      fx.message('thr-b', 'user', T1, 'hello')
      const reader = createT3ThreadReader({ dbPath: fx.dbPath, now: () => NOW, warn: () => {} })
      const first = await reader.read()
      fx.thread('thr-b', T2)
      fx.message('thr-b', 'assistant', T2, 'done')
      const second = await reader.read()
      const byId = (read: { threads: AgentLinkThread[] }, id: string): AgentLinkThread | undefined => read.threads.find((t) => t.threadId === id)
      expect(byId(second, 'thr-a')).toBe(byId(first, 'thr-a'))
      expect(byId(second, 'thr-b')).not.toBe(byId(first, 'thr-b'))
      expect(byId(second, 'thr-b')?.messages).toHaveLength(2)
    } finally {
      fx.close()
    }
  })

  it('the reader builds a new object when a descriptor field or a scheduled task of an unchanged thread changes', async () => {
    const fx = createFixture()
    try {
      fx.thread('thr-a', T1)
      fx.message('thr-a', 'user', T1, 'hello')
      const reader = createT3ThreadReader({ dbPath: fx.dbPath, now: () => NOW, warn: () => {} })
      const first = (await reader.read()).threads[0]
      fx.task('task-1', 'check back', 'thr-a')
      const second = (await reader.read()).threads[0]
      expect(second).not.toBe(first)
      expect(second?.scheduledTasks?.map((t) => t.title)).toEqual(['check back'])
    } finally {
      fx.close()
    }
  })

  it('reads the whole window again only after the configured interval (the agent runs with 5 minutes, the bridge with one)', async () => {
    const fx = createFixture()
    try {
      fx.thread('thr-a', '2026-10-09T10:00:00.000Z')
      fx.message('thr-a', 'user', T1, 'hello')
      fx.thread('thr-b', T1)
      fx.message('thr-b', 'user', T1, 'hello')
      let now = NOW.getTime()
      const reader = createT3ThreadReader({ dbPath: fx.dbPath, now: () => new Date(now), warn: () => {}, fullReadEveryMs: 300_000 })
      const first = (await reader.read()).threads.find((t) => t.threadId === 'thr-a')
      // A message that leaves `updated_at` where it was: a delta read does not query thr-a again, so only a whole-window read sees it.
      fx.message('thr-a', 'assistant', T1, 'a late answer')
      now += 60_000
      expect((await reader.read()).threads.find((t) => t.threadId === 'thr-a')).toBe(first)
      now += 240_000
      expect((await reader.read()).threads.find((t) => t.threadId === 'thr-a')?.messages).toHaveLength(2)
    } finally {
      fx.close()
    }
  })

  it('collects garbage after the first read and then after each whole-window read, so V8 returns the heap pages a whole-window read freed', async () => {
    const fx = createFixture()
    try {
      fx.thread('thr-a', T1)
      fx.message('thr-a', 'user', T1, 'hello')
      let now = NOW.getTime()
      let collected = 0
      const reader = createT3ThreadReader({ dbPath: fx.dbPath, now: () => new Date(now), warn: () => {}, fullReadEveryMs: 300_000, collectGarbage: () => { collected += 1 } })
      await reader.read()
      expect(collected).toBe(1)
      now += 60_000
      await reader.read()
      expect(collected).toBe(1)
      now += 240_000
      await reader.read()
      expect(collected).toBe(2)
    } finally {
      fx.close()
    }
  })

  it('collects in the same read as each whole-window read, even when the clock ran on between the last whole-window read and its collection (#4022)', async () => {
    const fx = createFixture()
    try {
      fx.thread('thr-a', T1)
      fx.message('thr-a', 'user', T1, 'hello')
      let now = NOW.getTime()
      let step = 10_000
      let collected = 0
      // Each clock call moves on `step` ms, as a 5 s whole-window read does: begin() reads t, finish() reads t + 10 s, the collection's clock reads t + 20 s.
      const clock = (): Date => {
        const read = new Date(now)
        now += step
        return read
      }
      const reader = createT3ThreadReader({ dbPath: fx.dbPath, now: clock, warn: () => {}, fullReadEveryMs: 300_000, collectGarbage: () => { collected += 1 } })
      await reader.read()
      expect(collected).toBe(1)
      // The next whole-window read starts 305 s after the last one finished, 285 s after the collection stamped its clock.
      step = 0
      now = NOW.getTime() + 315_000
      await reader.read()
      expect(collected).toBe(2)
      // A delta read 60 s later is not a whole-window read and collects nothing.
      now += 60_000
      await reader.read()
      expect(collected).toBe(2)
    } finally {
      fx.close()
    }
  })

  it('the agent serialises each thread object once, however many polls see it', async () => {
    const COUNT = 50
    const POLLS = 5
    let stringified = 0
    const counted = (i: number, version: number): AgentLinkThread => Object.defineProperty(linkThread(i, version), 'toJSON', { enumerable: false, value(this: AgentLinkThread) { stringified += 1; return { ...this } } })
    const stable = Array.from({ length: COUNT }, (_, i) => counted(i, 0))
    let threads = stable
    let handlers: SocketHandlers | undefined
    const agent = createAgent({
      hubUrl: 'ws://unused', machineId: 'm', agentVersion: 't', t3EnvironmentId: null, bootId: 'b', log: () => {},
      reader: { read: async () => ({ threads, problem: null }) },
      commands: { run: async () => ({}) }, pollIntervalMs: 0,
      timers: { setTimeout: () => setTimeout(() => {}, 0), clearTimeout: () => {} },
      createSocket: (_url, h) => { handlers = h; return { send: () => {}, close: () => {} } },
    })
    agent.start()
    handlers?.onOpen()
    await agent.poll()
    const afterConnect = stringified
    for (let p = 1; p <= POLLS; p += 1) {
      // The same objects but one: thread 0 is a new object each poll.
      threads = [counted(0, p), ...stable.slice(1)]
      await agent.poll()
    }
    agent.stop()
    // The connect snapshot digests each thread once and sends it once. Each later poll digests the one new object and sends it: two toJSON calls, never one per thread.
    expect(afterConnect).toBeLessThanOrEqual(COUNT * 2)
    expect(stringified - afterConnect).toBeLessThanOrEqual(POLLS * 2)
  })
})
