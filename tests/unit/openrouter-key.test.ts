import { describe, expect, it } from 'vitest'
import { readOpenRouterKey } from '../../src/model-select/openrouter-key.js'

const answer = (status: number, body: unknown): typeof fetch => async () => new Response(JSON.stringify(body), { status })

describe('readOpenRouterKey', () => {
  it('reads limit_remaining as the remaining credit', async () => {
    expect(await readOpenRouterKey({ apiKey: 'k', fetch: answer(200, { data: { limit_remaining: 0.42 } }) })).toEqual({ limitRemaining: 0.42 })
  })
  it('reads a null limit_remaining as a key with no limit', async () => {
    expect(await readOpenRouterKey({ apiKey: 'k', fetch: answer(200, { data: { limit_remaining: null } }) })).toEqual({ limitRemaining: null })
  })
  it('reports the key\'s label and workspace id as its identity, for the runway\'s account key (#3448)', async () => {
    expect((await readOpenRouterKey({ apiKey: 'k', fetch: answer(200, { data: { limit_remaining: 1, label: 'sk-or-v1-abc...xyz', workspace_id: 'ws-1' } }) })).keyId).toBe('sk-or-v1-abc...xyz|ws-1')
    expect((await readOpenRouterKey({ apiKey: 'k', fetch: answer(200, { data: { limit_remaining: 1, label: 'work key', workspace_id: null } }) })).keyId).toBe('work key|')
    expect('keyId' in (await readOpenRouterKey({ apiKey: 'k', fetch: answer(200, { data: { limit_remaining: 1 } }) }))).toBe(false)
  })
  it('sends the key as a bearer token', async () => {
    let auth = ''
    await readOpenRouterKey({ apiKey: 'sk-1', fetch: async (_url, init) => { auth = new Headers(init?.headers).get('authorization') ?? ''; return new Response(JSON.stringify({ data: {} })) } })
    expect(auth).toBe('Bearer sk-1')
  })
  it('rejects a non-2xx answer and a body without data', async () => {
    await expect(readOpenRouterKey({ apiKey: 'k', fetch: answer(401, {}) })).rejects.toThrow(/401/)
    await expect(readOpenRouterKey({ apiKey: 'k', fetch: answer(200, { nope: 1 }) })).rejects.toThrow(/no data/)
  })
})
