import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createT3Client } from '../../src/t3/client.js'
import { readLocalT3Origin } from '../../src/t3/runtime-url.js'
import { tmpDir } from '../helpers/tmp.js'

function runtimeFile(contents: unknown): string {
  const path = join(tmpDir('t3-runtime-'), 'server-runtime.json')
  writeFileSync(path, typeof contents === 'string' ? contents : JSON.stringify(contents))
  return path
}

describe('readLocalT3Origin: this machine\'s T3, from the file T3 writes at startup', () => {
  it('returns the origin when the recorded pid is alive', () => {
    const path = runtimeFile({ version: 1, pid: 4242, port: 3774, origin: 'http://127.0.0.1:3774' })
    expect(readLocalT3Origin({ path, isAlive: (pid) => pid === 4242 })).toBe('http://127.0.0.1:3774')
  })

  it('returns undefined when the recorded pid is dead (a stale file from a T3 that exited)', () => {
    const path = runtimeFile({ version: 1, pid: 4242, port: 3774, origin: 'http://127.0.0.1:3774' })
    expect(readLocalT3Origin({ path, isAlive: () => false })).toBeUndefined()
  })

  it('returns undefined for a missing file, malformed JSON, or an origin that is not a URL', () => {
    expect(readLocalT3Origin({ path: join(tmpdir(), 'no-such-t3-runtime.json'), isAlive: () => true })).toBeUndefined()
    expect(readLocalT3Origin({ path: runtimeFile('{not json'), isAlive: () => true })).toBeUndefined()
    expect(readLocalT3Origin({ path: runtimeFile({ pid: 1, origin: 'nope' }), isAlive: () => true })).toBeUndefined()
  })
})

describe('createT3Client: liveBaseUrl is read on every request', () => {
  afterEach(() => vi.restoreAllMocks())

  it('follows the URL when T3 restarts on another port between two calls', async () => {
    const urls: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      urls.push(String(input))
      return new Response('{}', { status: 500 })
    })
    let base = 'http://127.0.0.1:3773'
    const client = createT3Client({ baseUrl: 'http://127.0.0.1:3773', liveBaseUrl: () => base, token: 't' })
    await client.environment().catch(() => {})
    base = 'http://127.0.0.1:3774'
    await client.environment().catch(() => {})
    expect(urls.map((u) => new URL(u).origin)).toEqual(['http://127.0.0.1:3773', 'http://127.0.0.1:3774'])
  })
})
