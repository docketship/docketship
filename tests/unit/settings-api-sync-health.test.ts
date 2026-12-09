// @vitest-environment jsdom
// #1172, docketship#2362: `settingsApi.syncHealth` and the repo switches read the hub's `GET /api/repo-settings` and write `POST /api/repo-settings:switch`; the page no longer calls the bridge's `/api/sync` or `/api/repos`.
// The hub holds no sync lease, so the bridge's `stale`, `store: unreachable` and lease-end answers have no hub counterpart: a hub answer is never stale.
import { afterEach, describe, expect, it, vi } from 'vitest'

document.body.innerHTML = '<script type="application/json" id="picker-hub-config">{"url":"https://hub.example","token":"tok"}</script>'
const { settingsApi } = await import('../../src/page/settings-api.js')

const setting = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ repo: 'acme/widgets', enabled: true, tracker: 'github acme/widgets', readAt: '2026-10-30T01:00:00.000Z', error: null, failingSince: null, rateLimited: false, rateLimitedResetAt: null, ...over })
const urls: string[] = []
const answer = (body: unknown): void => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    urls.push(String(input))
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }))
}
afterEach(() => {
  vi.unstubAllGlobals()
  urls.length = 0
})

describe('settingsApi on the hub', () => {
  it('reads the repo switches from the hub and nothing from the bridge', async () => {
    answer([setting(), setting({ repo: 'acme/gadgets', enabled: false })])
    expect(await settingsApi.repos()).toEqual([{ repo: 'acme/widgets', enabled: true }, { repo: 'acme/gadgets', enabled: false }])
    expect(urls).toEqual(['https://hub.example/api/repo-settings'])
  })

  it('turns a repo off through the hub and answers the switches as they stand', async () => {
    answer([setting({ enabled: false })])
    expect(await settingsApi.setRepoEnabled('acme/widgets', false)).toMatchObject([{ repo: 'acme/widgets', enabled: false }])
    expect(urls).toEqual(['https://hub.example/api/repo-settings:switch'])
  })

  it('reports each repo\'s read health from the hub, never stale, and calls neither /api/sync nor /api/repos', async () => {
    answer([setting(), setting({ repo: 'acme/gadgets', error: 'Could not resolve to a Repository', failingSince: '2026-10-30T00:00:00.000Z', readAt: null })])
    const health = await settingsApi.syncHealth()
    expect(health.stale).toBe(false)
    expect(health.store).toBe('ok')
    expect(health.leaseExpiresAt).toBeNull()
    expect(health.repos.map((r) => [r.repo, r.issuesAt, r.error])).toEqual([['acme/widgets', '2026-10-30T01:00:00.000Z', null], ['acme/gadgets', null, 'Could not resolve to a Repository']])
    expect(urls).toEqual(['https://hub.example/api/repo-settings'])
    expect(urls.some((url) => /\/api\/(sync|repos)(\/|$)/.test(url))).toBe(false)
  })

  it('reports no repos when the hub serves none', async () => {
    answer([])
    expect(await settingsApi.syncHealth()).toEqual({ repos: [], stale: false, store: 'ok', leaseExpiresAt: null })
  })
})
