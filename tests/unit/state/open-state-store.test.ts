// docketship#5127: sqlite is the only supported state store besides `memory:`. A `redis:` or `rediss:` URL fails at open with a message that names sqlite.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { openStateStore } from '../../../src/state/open-state-store.js'

const dirs: string[] = []
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

describe('openStateStore (#5127)', () => {
  it('rejects redis://localhost with a message that names sqlite:', () => {
    expect(() => openStateStore('redis://localhost')).toThrow('unsupported state store scheme "redis"; use sqlite:<path>')
  })

  it('rejects rediss:// the same way, with the scheme it was given', () => {
    expect(() => openStateStore('rediss://user:secret@host:6380')).toThrow('unsupported state store scheme "rediss"; use sqlite:<path>')
  })

  it('never puts the URL or its password in the error', () => {
    try {
      openStateStore('redis://user:hunter2@host:6379')
      expect.unreachable('redis:// opened')
    } catch (error) {
      expect(String(error)).not.toContain('hunter2')
    }
  })

  it('rejects a URL with no scheme and an unknown scheme with the same message', () => {
    expect(() => openStateStore('/var/lib/docketship/state.db')).toThrow('unsupported state store scheme ""; use sqlite:<path>')
    expect(() => openStateStore('postgres://db')).toThrow('unsupported state store scheme "postgres"; use sqlite:<path>')
  })

  it('opens a memory store for a memory: url', async () => {
    const store = openStateStore('memory:')
    await store.set('k', 1)
    expect(await store.get('k')).toBe(1)
    await store.close()
  })

  it('opens a sqlite store for a sqlite: url, and a second store on the same file reads what the first wrote', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'open-store-'))
    dirs.push(dir)
    const url = `sqlite:${join(dir, 'state.db')}`
    const a = openStateStore(url)
    await a.set('k', { v: 1 })
    await a.putRecords('s', { one: 1 })
    const cursor = await a.append('log', { n: 1 })
    const b = openStateStore(url)
    expect(await b.get('k')).toEqual({ v: 1 })
    expect(await b.getAllRecords('s')).toEqual({ one: 1 })
    expect(await b.lastCursor('log')).toBe(cursor)
    const waiting = b.readAfter('log', cursor, { waitMs: 5000 })
    await a.append('log', { n: 2 })
    expect((await waiting).map((e) => e.entry)).toEqual([{ n: 2 }])
    await a.close()
    await b.close()
  })
})
