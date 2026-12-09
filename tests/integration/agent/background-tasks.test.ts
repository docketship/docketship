import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { createT3ThreadReader } from '../../../packages/agent/src/reader.js'
import { isLocalBackgroundTask } from '../../../src/t3/client.js'
import { createFixture, T1, T2 } from './agent-fixture.js'

describe('isLocalBackgroundTask', () => {
  it('counts awaited commands, subagents, and local monitors, while excluding PR watches and un-awaited commands', () => {
    expect(isLocalBackgroundTask({ taskId: 'b13rr9w6g', kind: 'command', awaited: true })).toBe(true)
    expect(isLocalBackgroundTask({ taskId: 'a45ee731', kind: 'subagent' })).toBe(true)
    expect(isLocalBackgroundTask({ taskId: 'm123', kind: 'monitor', awaited: true })).toBe(true)
    expect(isLocalBackgroundTask({ taskId: 'pull-request-watch:github.com/docketship/docketship#5411', kind: 'monitor', awaited: true })).toBe(false)
    expect(isLocalBackgroundTask({ taskId: 'bdevserver', kind: 'command' })).toBe(false)
    expect(isLocalBackgroundTask({ taskId: 'bdevserver', kind: 'command', awaited: false })).toBe(false)
  })
})

describe('createT3ThreadReader pendingBackgroundTasks', () => {
  it('attaches local background task counts, omits the field when 0, caches between delta reads, and refreshes when a running thread finishes', async () => {
    const fx = createFixture()
    try {
      let nowMs = Date.parse('2026-10-09T12:00:00.000Z')
      fx.thread('thr-bg', T1)
      fx.run('thr-bg', 1, 'completed', 'run-bg-1')
      fx.message('thr-bg', 'assistant', T1, 'WAITING ON CHECKS: preflight (t3_background_wait b1)')
      fx.thread('thr-idle', T1)
      fx.run('thr-idle', 1, 'completed', 'run-idle-1')
      fx.message('thr-idle', 'assistant', T1, 'Done')
      fx.thread('thr-run', T1)
      fx.run('thr-run', 1, 'running', 'run-run-1')

      let calls = 0
      let active = new Map<string, number>([['thr-bg', 1]])
      const reader = createT3ThreadReader({
        dbPath: fx.dbPath,
        now: () => new Date(nowMs),
        warn: () => {},
        backgroundTasks: async () => {
          calls += 1
          return new Map(active)
        },
        backgroundTasksRefreshMs: 60_000,
        backgroundTasksCooldownMs: 15_000,
      })

      // First read fetches background tasks once and attaches count only where > 0.
      const first = await reader.read()
      expect(calls).toBe(1)
      expect(first.threads.find((t) => t.threadId === 'thr-bg')?.pendingBackgroundTasks).toBe(1)
      expect('pendingBackgroundTasks' in (first.threads.find((t) => t.threadId === 'thr-idle') ?? {})).toBe(false)

      // Immediate second read reuses the cached background tasks without hitting T3 again.
      nowMs += 5_000
      const second = await reader.read()
      expect(calls).toBe(1)
      expect(second.threads.find((t) => t.threadId === 'thr-bg')).toBe(first.threads.find((t) => t.threadId === 'thr-bg'))

      // A running thread finishes after the cooldown: triggers a refresh before the 60s TTL expires.
      nowMs += 15_000
      const db = new DatabaseSync(fx.dbPath)
      try {
        db.prepare('UPDATE orchestration_v2_projection_runs SET status = ? WHERE thread_id = ?').run('completed', 'thr-run')
        db.prepare('UPDATE orchestration_v2_projection_threads SET updated_at = ? WHERE thread_id = ?').run(T2, 'thr-run')
      } finally {
        db.close()
      }
      active = new Map<string, number>([['thr-bg', 1], ['thr-run', 2]])
      const third = await reader.read()
      expect(calls).toBe(2)
      expect(third.threads.find((t) => t.threadId === 'thr-run')?.pendingBackgroundTasks).toBe(2)

      // Once the 60s TTL passes and a task clears, the field disappears.
      nowMs += 60_000
      active = new Map()
      const fourth = await reader.read()
      expect(calls).toBe(3)
      expect('pendingBackgroundTasks' in (fourth.threads.find((t) => t.threadId === 'thr-bg') ?? {})).toBe(false)
    } finally {
      fx.close()
    }
  })

  it('keeps the last known background task counts and does not fail the read when T3 is unreachable', async () => {
    const fx = createFixture()
    try {
      let nowMs = Date.parse('2026-10-09T12:00:00.000Z')
      fx.thread('thr-bg', T1)
      fx.run('thr-bg', 1, 'completed', 'run-bg-1')
      const warnings: string[] = []
      let fail = false
      const reader = createT3ThreadReader({
        dbPath: fx.dbPath,
        now: () => new Date(nowMs),
        warn: (m) => warnings.push(m),
        backgroundTasks: async () => {
          if (fail) throw new Error('T3 unreachable')
          return new Map([['thr-bg', 1]])
        },
        backgroundTasksRefreshMs: 60_000,
      })

      const first = await reader.read()
      expect(first.problem).toBeNull()
      expect(first.threads.find((t) => t.threadId === 'thr-bg')?.pendingBackgroundTasks).toBe(1)

      fail = true
      nowMs += 65_000
      const second = await reader.read()
      expect(second.problem).toBeNull()
      expect(second.threads.find((t) => t.threadId === 'thr-bg')?.pendingBackgroundTasks).toBe(1)
      expect(warnings.some((w) => w.includes('background tasks'))).toBe(true)
    } finally {
      fx.close()
    }
  })
})
