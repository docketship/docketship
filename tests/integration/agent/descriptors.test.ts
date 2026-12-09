// #2066: the agent reads the descriptors (title, worktree path, model) of the threads it reports, not of every thread in T3's table. On Beta the table holds 4,673 threads and the 14-day window 2,539.
import { describe, expect, it } from 'vitest'
import { createT3ThreadReader, readDescriptors } from '../../../packages/agent/src/reader.js'
import { createFixture, T1 } from './agent-fixture.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')

describe('thread descriptors (#2066)', () => {
  it('readDescriptors returns an entry for each requested thread id and none for the others', () => {
    const fx = createFixture()
    try {
      fx.thread('thr-a', T1)
      fx.thread('thr-b', T1)
      fx.thread('thr-c', T1)
      const found = readDescriptors(fx.dbPath, ['thr-a', 'thr-c', 'thr-missing'])
      expect([...found.keys()].sort()).toEqual(['thr-a', 'thr-c'])
      expect(found.get('thr-a')?.title).toBe('title thr-a')
    } finally {
      fx.close()
    }
  })

  it('readDescriptors reads more ids than one statement takes (1,000 threads)', () => {
    const fx = createFixture()
    try {
      const ids = Array.from({ length: 1000 }, (_, i) => `thr-${i}`)
      for (const id of ids) fx.thread(id, T1)
      expect(readDescriptors(fx.dbPath, ids).size).toBe(1000)
    } finally {
      fx.close()
    }
  })

  it('the reader still gives each thread it reports its title', async () => {
    const fx = createFixture()
    try {
      fx.thread('thr-new', T1)
      fx.message('thr-new', 'user', T1, 'hello')
      fx.thread('thr-other', T1)
      fx.message('thr-other', 'user', T1, 'hello')
      const read = await createT3ThreadReader({ dbPath: fx.dbPath, now: () => NOW, warn: () => {} }).read()
      expect(read.threads.map((t) => [t.threadId, t.title]).sort()).toEqual([['thr-new', 'title thr-new'], ['thr-other', 'title thr-other']])
    } finally {
      fx.close()
    }
  })
})
