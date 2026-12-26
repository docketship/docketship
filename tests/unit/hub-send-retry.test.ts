// Live, 2026-12-24: a stalled hub left a proxy to answer one `:token` call with an empty body. `brief post` gave up on the first try and printed no reason.
import { describe, expect, it } from 'vitest'
import { ghTokenCli, type TokenDeps } from '../../packages/hub/src/cli-http.js'

const good = (): Response => new Response(JSON.stringify({ token: 'tok_fixture', expiresAt: '2026-12-24T10:00:00.000Z' }), { status: 200 })

function rig(answers: Array<() => Response>) {
  const out: string[] = []
  const err: string[] = []
  const waits: number[] = []
  let calls = 0
  const deps: TokenDeps = {
    env: { DOCKETSHIP_HUB_URL: 'http://hub.test', DOCKETSHIP_API_TOKEN: 'x' },
    fetch: (async () => { const answer = answers[Math.min(calls, answers.length - 1)]!; calls += 1; return answer() }) as typeof fetch,
    out: (line) => void out.push(line),
    err: (line) => void err.push(line),
    sleep: async (ms) => void waits.push(ms),
  }
  return { deps, out, err, waits, calls: () => calls }
}

describe('gh-token against a hub that stalls', () => {
  it('tries again after an empty 502 and prints the token', async () => {
    const r = rig([() => new Response('', { status: 502 }), good])
    expect(await ghTokenCli(['o/r'], r.deps)).toBe(0)
    expect(r.out).toEqual(['tok_fixture'])
    expect(r.err).toEqual(['expires 2026-12-24T10:00:00.000Z'])
    expect(r.waits).toHaveLength(1)
  })

  it('tries again after a connection that fails', async () => {
    const r = rig([() => { throw new TypeError('fetch failed') }, good])
    expect(await ghTokenCli(['o/r'], r.deps)).toBe(0)
    expect(r.out).toEqual(['tok_fixture'])
  })

  it('names the HTTP status when every try answers an empty body', async () => {
    const r = rig([() => new Response('', { status: 502 })])
    expect(await ghTokenCli(['o/r'], r.deps)).toBe(1)
    expect(r.calls()).toBe(3)
    expect(r.err.join('\n')).toContain('the hub at http://hub.test answered HTTP 502 with an empty body')
  })

  it('does not repeat an answer the hub itself gave', async () => {
    const r = rig([() => new Response('{"name":"Unavailable"}', { status: 503 })])
    expect(await ghTokenCli(['o/r'], r.deps)).toBe(1)
    expect(r.calls()).toBe(1)
    expect(r.err[0]).toBe('{"name":"Unavailable"}')
  })
})
