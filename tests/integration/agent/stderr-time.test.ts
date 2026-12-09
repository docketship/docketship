// #4626: every line the agent writes to stderr starts with the ISO time, so a warning in docketship-agent.stderr.log can be placed against the
// timed lines of the stdout log. `console.warn` in t3-live.ts, sweeps-live.ts, sync-live.ts and machine-live.ts and the CLI's own `err` all reach
// `process.stderr.write`, so the stamp sits on that one stream.
import { Console } from 'node:console'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agentMain } from '../../../packages/agent/src/cli-main.ts'
import { stampStderr } from '../../../packages/agent/src/stamp-stderr.ts'

const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const captureStderr = (): string[] => {
  const written: string[] = []
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    return true
  }) as typeof process.stderr.write)
  // vitest replaces the global console; a Console over the stream writes the way a production process's own console does.
  vi.stubGlobal('console', new Console({ stdout: process.stdout, stderr: process.stderr }))
  return written
}

const linesOf = (written: readonly string[]): string[] => written.join('').split('\n').filter((line) => line !== '')

describe('agent run stderr', () => {
  it('starts every stderr line with the ISO time', async () => {
    const written = captureStderr()
    const code = await agentMain(['run', '--hub', 'ftp://not-a-hub.invalid'])
    expect(code).not.toBe(0)
    const lines = linesOf(written)
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) expect(line).toMatch(ISO_PREFIX)
  })

  it('restores the stream it wrapped when agentMain returns', async () => {
    const written = captureStderr()
    await agentMain(['run', '--hub', 'ftp://not-a-hub.invalid'])
    written.length = 0
    process.stderr.write('after\n')
    expect(written.join('')).toBe('after\n')
  })
})

describe('stampStderr', () => {
  const at = (iso: string) => () => new Date(iso)

  it('prefixes each line of a console.warn with the time', () => {
    const written = captureStderr()
    const restore = stampStderr(process.stderr, at('2026-11-27T22:10:00.000Z'))
    console.warn('agent: T3 environment id unavailable (x); open links wait for a restart')
    restore()
    expect(written.join('')).toBe('2026-11-27T22:10:00.000Z agent: T3 environment id unavailable (x); open links wait for a restart\n')
  })

  it('stamps each line of a multi-line chunk, and a line split across two writes once', () => {
    const written = captureStderr()
    const restore = stampStderr(process.stderr, at('2026-11-27T22:10:00.000Z'))
    process.stderr.write('one\ntwo\nthr')
    process.stderr.write('ee\n')
    restore()
    expect(written.join('')).toBe('2026-11-27T22:10:00.000Z one\n2026-11-27T22:10:00.000Z two\n2026-11-27T22:10:00.000Z three\n')
  })

  it('leaves a blank line unstamped', () => {
    const written = captureStderr()
    const restore = stampStderr(process.stderr, at('2026-11-27T22:10:00.000Z'))
    process.stderr.write('a\n\nb\n')
    restore()
    expect(written.join('')).toBe('2026-11-27T22:10:00.000Z a\n\n2026-11-27T22:10:00.000Z b\n')
  })
})
