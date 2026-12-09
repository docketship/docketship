// docketship#4121: the 5-minute full read built a new facts object, a new mapped thread and a new digest for every thread, changed or not. On a replica holding 5,785 threads
// those second copies were about 150 MB of what one full read allocated. A thread whose read is the same keeps its objects, and every reader gets the answer a first read gives.
import { afterEach, describe, expect, it } from 'vitest'
import { createT3ThreadReader } from '../../../packages/agent/src/index.js'
import { createT3Source, type T3SourceOptions } from '../../../packages/agent/src/source/t3-source.js'
import { createFixture, T1, T2 } from './agent-fixture.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')

type Fixture = ReturnType<typeof createFixture>
const open: Fixture[] = []
afterEach(() => {
  for (const fx of open.splice(0)) fx.close()
})

/** What the disk says about worktrees: no read of the database changes it. */
function disk() {
  const state = { missing: new Set<string>(), holder: null as string | null }
  const options = { pathExists: (path: string) => !state.missing.has(path), worktreeHolder: () => state.holder }
  return { state, options }
}

function seeded(): Fixture {
  const fx = createFixture()
  open.push(fx)
  fx.thread('thr-quiet', T2, { payload: { branch: 'story/quiet', worktreePath: '/w/quiet' } })
  fx.message('thr-quiet', 'user', T1, 'start')
  fx.message('thr-quiet', 'assistant', T2, 'done\nWAITING ON CHECKS: the suite')
  fx.run('thr-quiet', 1, 'completed', 'run-q')
  fx.thread('thr-other', T2)
  fx.message('thr-other', 'assistant', T2, 'GOAL: ship it')
  fx.run('thr-other', 1, 'completed', 'run-o')
  return fx
}

/** `fullReadEveryMs: 0` makes every read a full read, as the agent's 5-minute one is. */
const sourceOver = (fx: Fixture, options: Partial<T3SourceOptions> = {}) => createT3Source({ dbPath: fx.dbPath, now: () => NOW, warn: () => {}, reduceMessageText: true, fullReadEveryMs: 0, ...options })
const readerOver = (fx: Fixture, options: Partial<Parameters<typeof createT3ThreadReader>[0]> = {}) => createT3ThreadReader({ dbPath: fx.dbPath, now: () => NOW, warn: () => {}, fullReadEveryMs: 0, ...options })
const byId = <T extends { threadId: string }>(threads: readonly T[], id: string): T | undefined => threads.find((t) => t.threadId === id)

describe('a full read of an unchanged thread (#4121)', () => {
  it('hands the source reader and the agent reader the objects of the last read', async () => {
    const fx = seeded()
    const { options } = disk()
    const source = sourceOver(fx, options)
    const first = source.snapshot().threads
    const second = source.snapshot().threads
    for (const id of ['thr-quiet', 'thr-other']) expect(byId(second, id)).toBe(byId(first, id))

    const reader = readerOver(fx, options)
    const firstMapped = (await reader.read()).threads
    const secondMapped = (await reader.read()).threads
    for (const id of ['thr-quiet', 'thr-other']) expect(byId(secondMapped, id)).toBe(byId(firstMapped, id))
  })

  it('holds each message once after the second full read', () => {
    const fx = seeded()
    const source = sourceOver(fx, disk().options)
    source.snapshot()
    const threads = source.snapshot().threads
    const reported = threads.flatMap((t) => t.messages)
    expect(source.retainedMessages()).toHaveLength(reported.length)
  })
})

describe('each reader of a full read gets the answer a first read gives (#4121)', () => {
  /** After `change`, the held reader answers as a reader that never read before; the changed thread is a new object and the other one is not. */
  async function sameAsFirstRead(change: (fx: Fixture, state: ReturnType<typeof disk>['state']) => void, before: (state: ReturnType<typeof disk>['state']) => void = () => {}): Promise<void> {
    const fx = seeded()
    const { state, options } = disk()
    before(state)
    const reader = readerOver(fx, options)
    const source = sourceOver(fx, options)
    const first = (await reader.read()).threads
    const firstFacts = source.snapshot().threads
    change(fx, state)
    const held = (await reader.read()).threads
    const heldFacts = source.snapshot().threads
    expect(held).toEqual((await readerOver(fx, options).read()).threads)
    expect(heldFacts).toEqual(sourceOver(fx, options).snapshot().threads)
    expect(byId(held, 'thr-quiet')).not.toBe(byId(first, 'thr-quiet'))
    expect(byId(held, 'thr-quiet')).not.toEqual(byId(first, 'thr-quiet'))
    expect(byId(heldFacts, 'thr-quiet')?.version).not.toBe(byId(firstFacts, 'thr-quiet')?.version)
    expect(byId(held, 'thr-other')).toBe(byId(first, 'thr-other'))
  }

  it('a new message with the same updated_at', async () => {
    await sameAsFirstRead((fx) => fx.message('thr-quiet', 'assistant', '2026-10-09T11:45:00.000Z', 'Shall I continue?'))
  })

  it('a new run with the same updated_at', async () => {
    await sameAsFirstRead((fx) => fx.run('thr-quiet', 2, 'running', 'run-q2'))
  })

  it('a worktree deleted from the disk between two reads', async () => {
    await sameAsFirstRead((_fx, state) => void state.missing.add('/w/quiet'))
  })

  it('a deleted worktree whose branch is now checked out at another path', async () => {
    await sameAsFirstRead(
      (_fx, state) => void (state.holder = '/w/elsewhere'),
      (state) => void state.missing.add('/w/quiet'),
    )
  })

  it('a deleted worktree that is back on the disk', async () => {
    await sameAsFirstRead(
      (_fx, state) => void state.missing.delete('/w/quiet'),
      (state) => void state.missing.add('/w/quiet'),
    )
  })

  it('a title changed with the same updated_at (the mapped thread reads it from its own query)', async () => {
    const fx = seeded()
    const reader = readerOver(fx, disk().options)
    const first = (await reader.read()).threads
    fx.thread('thr-quiet', T2, { payload: { title: 'renamed', branch: 'story/quiet', worktreePath: '/w/quiet' } })
    const held = (await reader.read()).threads
    expect(byId(held, 'thr-quiet')).not.toBe(byId(first, 'thr-quiet'))
    expect(held).toEqual((await readerOver(fx, disk().options).read()).threads)
  })
})
