// @vitest-environment jsdom
// docketship#2362: a page whose shell names no hub keeps the bridge's routes for the Settings repo list and its switch, and shows no read health, instead of throwing for want of a hub.
import { afterEach, describe, expect, it, vi } from 'vitest'

document.body.innerHTML = ''
const { settingsApi } = await import('../../src/page/settings-api.js')

interface Call { url: string; method: string; body: unknown }
const calls: Call[] = []
const answer = (body: unknown): void => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }))
}
afterEach(() => {
  vi.unstubAllGlobals()
  calls.length = 0
})

describe('settingsApi with no hub configured', () => {
  it('reads the repo switches from the bridge\'s /api/repos', async () => {
    answer([{ repo: 'acme/widgets', enabled: true }])
    expect(await settingsApi.repos()).toEqual([{ repo: 'acme/widgets', enabled: true }])
    expect(calls).toEqual([{ url: '/api/repos', method: 'GET', body: undefined }])
  })

  it('turns a repo off through the bridge\'s PUT /api/repos/{repo}', async () => {
    answer([{ repo: 'acme/widgets', enabled: false }])
    expect(await settingsApi.setRepoEnabled('acme/widgets', false)).toEqual([{ repo: 'acme/widgets', enabled: false }])
    expect(calls).toEqual([{ url: '/api/repos/acme/widgets', method: 'PUT', body: { enabled: false } }])
  })

  it('reports no read health and calls no route', async () => {
    answer([])
    expect(await settingsApi.syncHealth()).toEqual({ repos: [], stale: false, store: 'ok', leaseExpiresAt: null })
    expect(calls).toEqual([])
  })

  // docketship#2417: the bridge serves no story-budget route, so a page with no hub rejects with a message the card shows and calls nothing.
  it('rejects the story budget calls and calls no route', async () => {
    answer({})
    await expect(settingsApi.storyBudget()).rejects.toThrow('The story budget is kept by the hub, and this page names none.')
    await expect(settingsApi.saveStoryBudget({ launches: 8 })).rejects.toThrow('The story budget is kept by the hub')
    await expect(settingsApi.resetStoryBudget()).rejects.toThrow('The story budget is kept by the hub')
    expect(calls).toEqual([])
  })

  it('has no System health to show and asks nothing (docketship#5126)', async () => {
    answer({})
    expect(await settingsApi.systemHealth?.()).toBeNull()
    expect(calls).toEqual([])
  })
})
