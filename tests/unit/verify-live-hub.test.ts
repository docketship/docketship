// docketship#2363: `docketship verify-live` compares the hub's build id (GET /api/system) with the merge commit when a hub is configured.
import { describe, expect, it, vi } from 'vitest'
import { hubBuildMatches, runVerifyLive, type VerifyLiveIo } from '../../src/cli/commands/verify-live.js'

const SHA = '687d1774c0ffee1234567890abcdef1234567890'
const HUB = { url: 'https://hub.example.test:8975/', token: 'hub-token' }

describe('hubBuildMatches', () => {
  it('is ok when the hub reports the merge sha shortened to its build id length', () => {
    expect(hubBuildMatches(SHA, '687d177')).toEqual({ ok: true, live: '687d177', expected: '687d177' })
  })
  it('fails naming both ids for another build, and for a dev build', () => {
    const other = hubBuildMatches(SHA, 'a317ee2')
    expect(other.ok).toBe(false)
    if (!other.ok) expect(other.reason).toContain('a317ee2')
    expect(hubBuildMatches(SHA, 'dev').ok).toBe(false)
  })
  it('fails when the hub reports no build id', () => {
    const result = hubBuildMatches(SHA, null)
    expect(result).toMatchObject({ ok: false, live: null })
    if (!result.ok) expect(result.reason).toContain('no buildId')
  })
})

function run(buildId: unknown) {
  let clock = 0
  const out: string[] = []
  const err: string[] = []
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(buildId === undefined ? { ok: true } : { ok: true, version: '1', policy: false, buildId }))
  const io: VerifyLiveIo = {
    url: 'http://127.0.0.1:8974/',
    hub: HUB,
    fetch: fetcher,
    now: () => (clock += 60_000),
    sleep: async () => undefined,
    isAncestor: async () => false,
    readUpdaterState: () => ({ phase: 'live', target: SHA, live: SHA, at: '2026-11-06T12:00:00.000Z' }),
    out: (t) => out.push(t),
    err: (t) => err.push(t),
  }
  return { done: runVerifyLive([SHA], io), fetcher, out, err }
}

describe('docketship verify-live through the hub', () => {
  it('reads the hub\'s /api/system with the bearer token and passes on the merge commit\'s build id', async () => {
    const { done, fetcher, out } = run('687d177')
    expect(await done).toBe(0)
    const [url, init] = fetcher.mock.calls[0] ?? []
    expect(String(url)).toBe('https://hub.example.test:8975/api/system')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer hub-token')
    expect(fetcher.mock.calls.every(([u]) => String(u).startsWith('https://hub.example.test:8975/'))).toBe(true)
    expect(out.join('')).toMatch(/verdict: ok, live 687d177 expected 687d177: the hub at https:\/\/hub\.example\.test:8975\/ runs the merge commit/)
  })

  it('fails naming the live and expected build when the hub keeps running another build', async () => {
    const { done, err } = run('a317ee2')
    expect(await done).toBe(1)
    expect(err.join('')).toContain('live a317ee2 expected 687d177')
    expect(err.join('')).toContain('verdict: FAIL')
  })
})
