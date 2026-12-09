import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { envFromFile, parseEnvFile } from '../../src/model-select/env-file.js'
import { selectModel } from '../../src/model-select/select.js'
import { tmpDir } from '../helpers/tmp.js'

// #873: the bridge's TYPESAFE_API_KEY lives in ~/.config/docketship/env, which a regenerated launchd plist does not touch.
describe('parseEnvFile', () => {
  it('reads KEY=value lines, skipping comments and blanks, with optional export and quotes', () => {
    const text = ['# the bridge env', '', 'TYPESAFE_API_KEY=tk-123', 'export OTHER="quoted value"', "SINGLE='s'", 'NOT A LINE', 'EMPTY='].join('\n')
    expect(parseEnvFile(text)).toEqual({ TYPESAFE_API_KEY: 'tk-123', OTHER: 'quoted value', SINGLE: 's', EMPTY: '' })
  })
})

describe('envFromFile', () => {
  const file = (text: string) => {
    const path = join(tmpDir('env-file-'), 'env')
    writeFileSync(path, text)
    return path
  }
  it('fills a key the process env lacks or holds empty, and leaves a set key alone', () => {
    const path = file('TYPESAFE_API_KEY=from-file\nOPENROUTER_API_KEY=from-file\n')
    expect(envFromFile({ OPENROUTER_API_KEY: 'from-env', TYPESAFE_API_KEY: '' }, path)).toEqual({ OPENROUTER_API_KEY: 'from-env', TYPESAFE_API_KEY: 'from-file' })
  })
  it('returns the process env when the file is missing or no path is given', () => {
    expect(envFromFile({ A: '1' }, join(tmpdir(), 'no-such-dir-873', 'env'))).toEqual({ A: '1' })
    expect(envFromFile({ A: '1' }, undefined)).toEqual({ A: '1' })
  })
})

describe('selectModel with an env file', () => {
  it('calls Jev with the key the env file holds when the process env has none', async () => {
    const path = join(tmpDir('env-file-'), 'env')
    writeFileSync(path, 'TYPESAFE_API_KEY=tk-file\n')
    const fetchFake = vi.fn(async (_url: unknown, _init?: unknown) => new Response(JSON.stringify({ model: 'jev-1', answers: { tier: { type: 'choice', choice: 'deep', confidence: 1, probabilities: {} } }, usage: {} }), { status: 200 })) as unknown as typeof fetch
    const sel = await selectModel(
      { env: {}, envFile: path, fetch: fetchFake, runSwap: async () => '', issueText: async () => ({ title: 't', body: '' }) },
      { repo: 'o/r', number: 1, title: 't' },
    )
    expect(sel.tierSource).toBe('jev')
    expect(sel.tier).toBe('deep')
    const [url, init] = (fetchFake as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, { headers: Record<string, string> }]
    // docketship#2273: the Jev call URL, asserted before auto-model-select.test.ts (bridge route) went.
    expect(url).toBe('https://api.typesafe.ai/v1/systemone')
    expect(init.headers.authorization).toBe('Bearer tk-file')
  })
  it('notes the skipped Jev call and names the env file when neither holds a key', async () => {
    const sel = await selectModel(
      { env: {}, envFile: join(tmpdir(), 'no-such-dir-873', 'env'), fetch: vi.fn() as unknown as typeof fetch, runSwap: async () => '', issueText: async () => ({ title: 't', body: '' }) },
      { repo: 'o/r', number: 1, title: 't' },
    )
    expect(sel.tierSource).toBe('rule')
    expect(sel.notes.join(' ')).toContain('jev skipped: TYPESAFE_API_KEY unset')
    expect(sel.notes.join(' ')).toContain('no-such-dir-873/env')
  })
})

