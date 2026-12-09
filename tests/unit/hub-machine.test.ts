// @vitest-environment jsdom
// #2361: the setup page, the Settings theme and tailnet reads and the theme reads call the hub when the shell names one (the bridge-served page) or says the hub serves the page (same origin).
// With no hub in the shell each call still goes to the page's own bridge route. The hub answers the bridge's body shapes, so the page code above these clients is unchanged.
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { api } from '../../src/page/api.js'
import { settingsApi } from '../../src/page/settings-api.js'
import { setupApi } from '../../src/page/setup-api.js'

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const shellConfig = (value: unknown): void => {
  document.body.innerHTML = `<script type="application/json" id="picker-hub-config">${JSON.stringify(value)}</script>`
}

let fetchMock: Mock<(url: string, init?: RequestInit) => Promise<Response>>
beforeEach(() => {
  fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const sent = (): Array<{ url: string; method: string; auth: string | undefined; body: unknown }> =>
  fetchMock.mock.calls.map(([url, init]) => ({
    url,
    method: init?.method ?? 'GET',
    auth: (init?.headers as Record<string, string> | undefined)?.authorization,
    body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
  }))

describe('a bridge-served page whose shell names a hub', () => {
  beforeEach(() => shellConfig({ url: 'https://hub.example/', token: 'tok' }))

  it('loads the setup state and posts each setup write to the hub with the bearer token', async () => {
    fetchMock.mockImplementation(async () => json({ ok: true, steps: [] }))
    await setupApi.load()
    await setupApi.applyRepos(['octo/alpha'])
    await setupApi.applyRepoSetup([{ repo: 'octo/alpha', label: true }])
    await setupApi.declineApp('octo/alpha')
    await setupApi.untrack('octo/beta')
    await setupApi.signIn()
    await setupApi.openFirstView()
    expect(sent()).toEqual([
      { url: 'https://hub.example/api/setup', method: 'GET', auth: 'Bearer tok', body: undefined },
      { url: 'https://hub.example/api/setup:apply-repos', method: 'POST', auth: 'Bearer tok', body: { repos: ['octo/alpha'] } },
      { url: 'https://hub.example/api/setup:apply-repo-setup', method: 'POST', auth: 'Bearer tok', body: { rows: [{ repo: 'octo/alpha', label: true }] } },
      { url: 'https://hub.example/api/setup:record-choice', method: 'POST', auth: 'Bearer tok', body: { declinedApp: 'octo/alpha' } },
      { url: 'https://hub.example/api/setup:record-choice', method: 'POST', auth: 'Bearer tok', body: { untracked: 'octo/beta' } },
      { url: 'https://hub.example/api/setup:sign-in', method: 'POST', auth: 'Bearer tok', body: {} },
      { url: 'https://hub.example/api/setup:apply-first-view', method: 'POST', auth: 'Bearer tok', body: {} },
    ])
  })

  it('shows the message of a hub refusal, as the setup page shows the bridge error text', async () => {
    fetchMock.mockResolvedValue(json({ name: 'BadRequest', message: 'body needs a non-empty repos array', code: 400 }, 400))
    await expect(setupApi.applyRepos([])).rejects.toThrow('body needs a non-empty repos array')
  })

  it('reads the theme sync, the saved report time and the tailnet addresses from the hub machine records', async () => {
    fetchMock.mockImplementation(async (url: string) => json(url.endsWith('/theme-setup') ? { reportedAt: '2026-11-07T12:00:00.000Z' } : url.endsWith('/tailnet-access') ? { state: 'ready', bridgePort: 1, addresses: [], missingAllowedHosts: [] } : { threadId: 't-1' }))
    expect(await settingsApi.themeReportedAt?.()).toBe('2026-11-07T12:00:00.000Z')
    expect(await settingsApi.tailnetAccess()).toMatchObject({ state: 'ready' })
    expect(await settingsApi.syncTheme?.()).toEqual({ threadId: 't-1' })
    expect(await api.themeReportedAt()).toBe('2026-11-07T12:00:00.000Z')
    expect(await api.syncTheme()).toEqual({ threadId: 't-1' })
    expect(sent().map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET https://hub.example/api/machine/theme-setup',
      'GET https://hub.example/api/machine/tailnet-access',
      'POST https://hub.example/api/machine:sync-theme',
      'GET https://hub.example/api/machine/theme-setup',
      'POST https://hub.example/api/machine:sync-theme',
    ])
  })
})

describe('a page the hub serves', () => {
  it('calls its own origin with no bearer header, which the session cookie replaces', async () => {
    shellConfig({ sameOrigin: true })
    fetchMock.mockImplementation(async () => json({ steps: [] }))
    await setupApi.load()
    expect(sent()).toEqual([{ url: `${location.origin}/api/setup`, method: 'GET', auth: undefined, body: undefined }])
  })
})

describe('a page whose shell names no hub', () => {
  it('keeps calling its bridge routes for the settings and theme reads', async () => {
    fetchMock.mockImplementation(async () => json({ reportedAt: null, theme: null }))
    await settingsApi.themeReportedAt?.()
    expect(sent().map((c) => c.url)).toEqual(['/api/theme-setup'])
  })

  it('refuses each setup call without a request, since no server answers /api/setup routes without a hub', async () => {
    await expect(setupApi.load()).rejects.toThrow('the page shell names no hub')
    await expect(setupApi.applyRepos(['octo/alpha'])).rejects.toThrow('the page shell names no hub')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
