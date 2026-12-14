// docketship#200: the Messages API adapter reads the key per call, passes the request through unchanged, and turns a typed API error into a short message.
import Anthropic from '@anthropic-ai/sdk'
import { describe, expect, it } from 'vitest'
import { createCardReasonCall } from '../../../src/adapters/card-reason-model.ts'
import { reasonRequest } from '../../../src/core/card-reason.ts'

const request = reasonRequest({ question: 'q', why: 'w', options: [{ op: 'merge', label: 'Merge', outcome: 'o' }] }, { op: 'merge', label: 'Merge', outcome: 'o' })

describe('createCardReasonCall', () => {
  it('throws ANTHROPIC_API_KEY is unset when the key is missing or empty, and never builds a client', async () => {
    let built = 0
    const make = (): never => { built += 1; throw new Error('no') }
    await expect(createCardReasonCall(() => undefined, make)(request)).rejects.toThrow('ANTHROPIC_API_KEY is unset')
    await expect(createCardReasonCall(() => '', make)(request)).rejects.toThrow('ANTHROPIC_API_KEY is unset')
    expect(built).toBe(0)
  })
  it('builds the client with the key read at call time and sends the request body as it is', async () => {
    const seen: Array<{ key: string; body: unknown }> = []
    let key = 'k1'
    const call = createCardReasonCall(() => key, (apiKey) => ({ messages: { create: async (body) => { seen.push({ key: apiKey, body }); return { stop_reason: 'end_turn', content: [] } } } }))
    await call(request)
    key = 'k2'
    await call(request)
    expect(seen.map((s) => s.key)).toEqual(['k1', 'k2'])
    expect(seen[0]!.body).toBe(request)
  })
  it('turns a typed API error into a message with its status, and a connection error into a short message', async () => {
    const status = createCardReasonCall(() => 'k', () => ({ messages: { create: async () => { throw new Anthropic.RateLimitError(429, undefined, 'slow down', new Headers()) } } }))
    await expect(status(request)).rejects.toThrow(/Claude answered 429/)
    const down = createCardReasonCall(() => 'k', () => ({ messages: { create: async () => { throw new Anthropic.APIConnectionError({}) } } }))
    await expect(down(request)).rejects.toThrow('Claude could not be reached')
  })
})
