// docketship#3834: `docketship brief answer` posts to the hub's `asks:backfill` and prints "N answered, M remaining".
import { describe, expect, it } from 'vitest'
import { runBriefAnswer, type AnswerBackfillIo } from '../../src/cli/commands/brief-answer-cli.js'

function setup(status: number, body: unknown) {
  const out: string[] = []
  const err: string[] = []
  const calls: Array<{ url: string; method: string | undefined }> = []
  const io: AnswerBackfillIo = {
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    hub: { url: 'https://hub.test/', token: 'tkn' },
    fetch: (async (url: string, init?: RequestInit) => { calls.push({ url: String(url), method: init?.method }); return new Response(JSON.stringify(body), { status }) }) as unknown as typeof fetch,
  }
  return { io, out, err, calls }
}

describe('brief answer', () => {
  it('posts the backfill and prints the counts', async () => {
    const t = setup(200, { answered: 3, remaining: 2 })
    expect(await runBriefAnswer([], t.io)).toBe(0)
    expect(t.calls).toEqual([{ url: 'https://hub.test/api/asks:backfill', method: 'POST' }])
    expect(t.out.join('')).toBe('3 answered, 2 remaining\n')
  })
  it('exits 1 when the hub refuses', async () => {
    const t = setup(403, {})
    expect(await runBriefAnswer([], t.io)).toBe(1)
    expect(t.err.join('')).toContain('403')
  })
})
