// A read pass opens statev2.sqlite once and queries descriptors only for the threads whose `updatedAt` moved. Before, every db-watch signal opened the
// database four times (snapshot, descriptors, scheduled tasks, pending requests) and read the descriptor of every thread in the 14-day window.
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { createT3ThreadReader } from '../../../packages/agent/src/reader.js'
import { ports } from '../../../src/ports/index.js'
import { installPorts } from '../../helpers/install-ports.js'
import { createFixture, T1, T2 } from './agent-fixture.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const T3 = '2026-10-09T11:45:00.000Z'

/** Wraps `ports().t3.openDb` (every T3 database open of the reader goes through it) to count handles and record the bound ids of each descriptor statement. */
function countingPorts() {
  const counts = { opens: 0, descriptorIds: [] as string[][] }
  const real = { ...ports() }
  const previous = installPorts({
    ...real,
    t3: {
      ...real.t3,
      openDb: (path, options) => {
        counts.opens += 1
        return new Proxy(real.t3.openDb(path, options), {
          get(target, prop) {
            if (prop !== 'prepare') {
              const value = Reflect.get(target, prop)
              return typeof value === 'function' ? value.bind(target) : value
            }
            return (sql: string) =>
              new Proxy(target.prepare(sql), {
                get(statement, name) {
                  const value = Reflect.get(statement, name)
                  if (name !== 'all') return typeof value === 'function' ? value.bind(statement) : value
                  return (...params: Array<string | number>) => {
                    if (sql.includes('AS model_selection')) counts.descriptorIds.push(params.map(String))
                    return statement.all(...params)
                  }
                },
              })
          },
        })
      },
    },
  })
  return {
    counts,
    reset: (): void => {
      counts.opens = 0
      counts.descriptorIds = []
    },
    restore: (): void => {
      installPorts(previous)
    },
  }
}

function seed(fx: ReturnType<typeof createFixture>, ids: string[]): void {
  // Three threads an hour older than the newest, so a delta read does not query them again.
  for (const id of ids) {
    fx.thread(id, id === 'thr-b' ? T1 : '2026-10-09T10:00:00.000Z')
    fx.message(id, 'user', T1, 'hello')
  }
}

describe('one open and delta-only descriptors per read pass', () => {
  it('opens the database once in a first read and once in a delta read', async () => {
    const fx = createFixture()
    const { counts, reset, restore } = countingPorts()
    try {
      seed(fx, ['thr-a', 'thr-b', 'thr-c'])
      const reader = createT3ThreadReader({ dbPath: fx.dbPath, now: () => NOW, warn: () => {}, fullReadEveryMs: 300_000 })
      await reader.read()
      expect(counts.opens).toBe(1)
      reset()
      fx.thread('thr-b', T2)
      fx.message('thr-b', 'assistant', T2, 'done')
      const second = await reader.read()
      expect(counts.opens).toBe(1)
      expect(second.threads.find((t) => t.threadId === 'thr-b')?.messages).toHaveLength(2)
    } finally {
      restore()
      fx.close()
    }
  })

  it('queries descriptors only for the thread whose updatedAt changed, and keeps the others', async () => {
    const fx = createFixture()
    const { counts, reset, restore } = countingPorts()
    try {
      seed(fx, ['thr-a', 'thr-b', 'thr-c'])
      const reader = createT3ThreadReader({ dbPath: fx.dbPath, now: () => NOW, warn: () => {}, fullReadEveryMs: 300_000 })
      const first = await reader.read()
      expect(counts.descriptorIds.flat().sort()).toEqual(['thr-a', 'thr-b', 'thr-c'])
      reset()
      fx.thread('thr-b', T2, { payload: { title: 'renamed' } })
      const second = await reader.read()
      expect(counts.descriptorIds).toEqual([['thr-b']])
      const byId = (read: typeof first, id: string) => read.threads.find((t) => t.threadId === id)
      expect(byId(second, 'thr-b')?.title).toBe('renamed')
      expect(byId(second, 'thr-a')).toBe(byId(first, 'thr-a'))
      expect(byId(second, 'thr-c')).toBe(byId(first, 'thr-c'))
      expect(byId(second, 'thr-a')?.title).toBe('title thr-a')
    } finally {
      restore()
      fx.close()
    }
  })

  it('queries no descriptors at all in a pass where no thread changed', async () => {
    const fx = createFixture()
    const { counts, reset, restore } = countingPorts()
    try {
      seed(fx, ['thr-a', 'thr-b'])
      const reader = createT3ThreadReader({ dbPath: fx.dbPath, now: () => NOW, warn: () => {}, fullReadEveryMs: 300_000 })
      await reader.read()
      reset()
      await reader.read()
      expect(counts.opens).toBe(1)
      expect(counts.descriptorIds).toEqual([])
    } finally {
      restore()
      fx.close()
    }
  })

  it('evicts the descriptor of a thread that aged out of the 14-day window and reads it again when it returns', async () => {
    const fx = createFixture()
    const { counts, reset, restore } = countingPorts()
    try {
      seed(fx, ['thr-a', 'thr-b'])
      // Inside the window now (cutoff 2026-09-25T12:00Z), outside it two hours later.
      fx.thread('thr-old', '2026-09-25T13:00:00.000Z')
      fx.message('thr-old', 'user', T1, 'hello')
      let now = NOW.getTime()
      const reader = createT3ThreadReader({ dbPath: fx.dbPath, now: () => new Date(now), warn: () => {}, fullReadEveryMs: 1e9 })
      expect((await reader.read()).threads.map((t) => t.threadId).sort()).toEqual(['thr-a', 'thr-b', 'thr-old'])
      expect(reader.heldDescriptorIds().sort()).toEqual(['thr-a', 'thr-b', 'thr-old'])
      // An old thread that is still open stays in the read (the hand-settle pass); an archived one drops out with the window.
      fx.thread('thr-old', '2026-09-25T13:00:00.000Z', { archivedAt: '2026-09-25T13:00:00.000Z' })
      now += 2 * 60 * 60_000
      const aged = await reader.read()
      expect(aged.threads.map((t) => t.threadId).sort()).toEqual(['thr-a', 'thr-b'])
      expect(reader.heldDescriptorIds().sort()).toEqual(['thr-a', 'thr-b'])
      reset()
      fx.thread('thr-old', T3, { payload: { title: 'back again' } })
      const returned = await reader.read()
      expect(counts.descriptorIds).toEqual([['thr-old']])
      expect(returned.threads.find((t) => t.threadId === 'thr-old')?.title).toBe('back again')
    } finally {
      restore()
      fx.close()
    }
  })

  it('shows a new scheduled task and a new pending request at once, though no thread moved and no descriptor was queried', async () => {
    const fx = createFixture()
    const { counts, reset, restore } = countingPorts()
    try {
      seed(fx, ['thr-a', 'thr-b'])
      const reader = createT3ThreadReader({ dbPath: fx.dbPath, now: () => NOW, warn: () => {}, fullReadEveryMs: 300_000 })
      const first = await reader.read()
      const a = first.threads.find((t) => t.threadId === 'thr-a')
      expect(a?.scheduledTasks).toEqual([])
      expect(a?.pendingRequest).toBe(false)
      reset()
      fx.task('task-1', 'check back', 'thr-a')
      fx.request('thr-a', 'pending')
      const second = await reader.read()
      const after = second.threads.find((t) => t.threadId === 'thr-a')
      expect(after?.scheduledTasks?.map((t) => t.title)).toEqual(['check back'])
      expect(after?.pendingRequest).toBe(true)
      expect(second.threads.find((t) => t.threadId === 'thr-b')).toBe(first.threads.find((t) => t.threadId === 'thr-b'))
      expect(counts.opens).toBe(1)
      expect(counts.descriptorIds).toEqual([])
    } finally {
      restore()
      fx.close()
    }
  })

  it('reads every descriptor again in a whole-window read, so a title that moved without updatedAt is picked up', async () => {
    const fx = createFixture()
    const { counts, reset, restore } = countingPorts()
    try {
      seed(fx, ['thr-a', 'thr-b'])
      let now = NOW.getTime()
      const reader = createT3ThreadReader({ dbPath: fx.dbPath, now: () => new Date(now), warn: () => {}, fullReadEveryMs: 300_000 })
      await reader.read()
      fx.thread('thr-a', '2026-10-09T10:00:00.000Z', { payload: { title: 'quiet rename' } })
      now += 60_000
      expect((await reader.read()).threads.find((t) => t.threadId === 'thr-a')?.title).toBe('title thr-a')
      reset()
      now += 240_000
      const whole = await reader.read()
      expect(counts.descriptorIds.flat().sort()).toEqual(['thr-a', 'thr-b'])
      expect(whole.threads.find((t) => t.threadId === 'thr-a')?.title).toBe('quiet rename')
    } finally {
      restore()
      fx.close()
    }
  })

  it('keeps the old errors: an unreadable scheduled_tasks table leaves scheduledTasks out and still reports the threads', async () => {
    const fx = createFixture()
    try {
      seed(fx, ['thr-a'])
      const warnings: string[] = []
      const raw = new DatabaseSync(fx.dbPath)
      raw.exec('DROP TABLE scheduled_tasks')
      raw.close()
      const read = await createT3ThreadReader({ dbPath: fx.dbPath, now: () => NOW, warn: (m) => warnings.push(m) }).read()
      expect(read.problem).toBeNull()
      expect(read.threads[0]?.scheduledTasks).toBeUndefined()
      expect(warnings.some((m) => m.includes('scheduled tasks unreadable'))).toBe(true)
    } finally {
      fx.close()
    }
  })
})
