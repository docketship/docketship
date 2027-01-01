// @vitest-environment jsdom
// docketship#2359: the Settings page and the saved-views menu read projects, prefs and the viewer from the hub when the page shell names one, and from the bridge when it names none.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const HUB_URL = 'https://hub.example.test:8975'
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
  document.head.innerHTML = ''
})

async function apis(withHub: boolean) {
  document.head.innerHTML = withHub ? `<script type="application/json" id="picker-hub-config">${JSON.stringify({ url: HUB_URL, token: 'hub-token' })}</script>` : ''
  vi.resetModules()
  const { settingsApi } = await import('../../src/page/settings-api.js')
  const { viewsApi } = await import('../../src/page/views-api.js')
  return { settingsApi, viewsApi }
}

const requests = (): string[] => (fetchMock.mock.calls as Array<[string, RequestInit | undefined]>).map(([url, init]) => `${init?.method ?? 'GET'} ${url}`)

describe('with a hub in the page shell', () => {
  it('reads projects, prefs and the viewer from the hub and writes a pref with POST /api/me/prefs', async () => {
    const { settingsApi, viewsApi } = await apis(true)
    fetchMock.mockResolvedValueOnce(json({ projects: [{ project: '/a', label: 'a', ready: 1, total: 2 }] }))
    expect(await settingsApi.projects()).toEqual([{ project: '/a', label: 'a', ready: 1, total: 2 }])
    fetchMock.mockResolvedValueOnce(json({ 'picker.groupBy': 'epic' }))
    expect(await settingsApi.loadPrefs()).toEqual({ 'picker.groupBy': 'epic' })
    fetchMock.mockResolvedValueOnce(json({ key: 'picker.groupBy', value: 'repo' }, 201))
    await settingsApi.savePref('picker.groupBy', 'repo')
    fetchMock.mockResolvedValueOnce(json({ login: 'example-owner', role: 'maintainer', readOnly: false }))
    expect(await settingsApi.viewer()).toEqual({ login: 'example-owner', role: 'maintainer', readOnly: false })
    fetchMock.mockResolvedValueOnce(json({ login: 'example-owner', role: 'maintainer', readOnly: false }))
    expect(await viewsApi.viewer()).toMatchObject({ role: 'maintainer' })
    expect(requests()).toEqual([`GET ${HUB_URL}/api/repos/projects`, `GET ${HUB_URL}/api/me/prefs`, `POST ${HUB_URL}/api/me/prefs`, `GET ${HUB_URL}/api/me/viewer`, `GET ${HUB_URL}/api/me/viewer`])
    for (const [, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) expect(new Headers(init.headers).get('authorization')).toBe('Bearer hub-token')
  })

  it('reads the System card\'s health from GET /api/system/health with the hub token (docketship#5126)', async () => {
    const { settingsApi } = await apis(true)
    fetchMock.mockResolvedValueOnce(json({ asOf: '2026-12-03T10:00:00.000Z', store: null, relay: null }))
    expect(await settingsApi.systemHealth?.()).toMatchObject({ asOf: '2026-12-03T10:00:00.000Z' })
    expect(requests()).toEqual([`GET ${HUB_URL}/api/system/health`])
  })

  it('reads and writes the limits, model-select, repo, autostart-repo and template cards on the hub, and the saved views', async () => {
    const { settingsApi, viewsApi } = await apis(true)
    const limits = { limits: {}, effective: {}, usage: { running: 0, autostartsLastHour: 0 }, peer: { url: null, state: 'none' }, owner: true, problems: [], file: 'the shared store' }
    fetchMock.mockResolvedValueOnce(json(limits))
    expect(await settingsApi.limits()).toEqual(limits)
    fetchMock.mockResolvedValueOnce(json(limits))
    await settingsApi.saveLimits({ machine: { maxThreads: 6 } })
    fetchMock.mockResolvedValueOnce(json({ ok: true }))
    await settingsApi.resetLimits()
    const budget = { limits: { launches: 8, turns: 50, hours: 72 }, defaults: { launches: 8, turns: 50, hours: 72 }, overridden: false, problems: [] }
    fetchMock.mockResolvedValueOnce(json(budget))
    expect(await settingsApi.storyBudget()).toEqual(budget)
    fetchMock.mockResolvedValueOnce(json(budget))
    await settingsApi.saveStoryBudget({ launches: 8, turns: 50, hours: 72 })
    fetchMock.mockResolvedValueOnce(json({ ok: true }))
    await settingsApi.resetStoryBudget()
    fetchMock.mockResolvedValueOnce(json({ threshold: 70 }))
    await settingsApi.modelSelect()
    fetchMock.mockResolvedValueOnce(json({ threshold: 55, warnings: ['w'] }))
    expect(await settingsApi.saveModelSelect({ threshold: 55 })).toMatchObject({ warnings: ['w'] })
    fetchMock.mockResolvedValueOnce(json({ ok: true }))
    await settingsApi.resetModelSelect()
    fetchMock.mockResolvedValueOnce(json([{ repo: 'acme/app', enabled: true }]))
    expect(await settingsApi.repos()).toEqual([{ repo: 'acme/app', enabled: true }])
    fetchMock.mockResolvedValueOnce(json([{ repo: 'acme/app', enabled: false }]))
    expect(await settingsApi.setRepoEnabled('acme/app', false)).toEqual([{ repo: 'acme/app', enabled: false }])
    fetchMock.mockResolvedValueOnce(json({ set: false, repos: [] }))
    await settingsApi.autostartRepos()
    fetchMock.mockResolvedValueOnce(json({ ok: true }))
    fetchMock.mockResolvedValueOnce(json({ set: true, repos: [] }))
    expect(await settingsApi.saveAutostartRepos(['acme/app'])).toEqual({ set: true, repos: [] })
    fetchMock.mockResolvedValueOnce(json({ repo: 'acme/app', templates: [] }))
    await settingsApi.templates('/work/app')
    fetchMock.mockResolvedValueOnce(json({ ok: true }))
    await settingsApi.save('start', 'Work {{id}}')
    fetchMock.mockResolvedValueOnce(json({ ok: true }))
    await settingsApi.remove('start')
    fetchMock.mockResolvedValueOnce(json({ views: [] }))
    expect(await viewsApi.list()).toEqual([])
    const view = { view: null, viewEpic: null, groupBy: 'state' as const, sort: null, filter: '' }
    fetchMock.mockResolvedValueOnce(json({ ok: true }))
    await viewsApi.save('mine', view)
    fetchMock.mockResolvedValueOnce(json({ ok: true }))
    await viewsApi.remove('mine', 'shared')
    fetchMock.mockResolvedValueOnce(json({ ok: true }))
    await viewsApi.publish('mine')
    expect(requests()).toEqual([
      `GET ${HUB_URL}/api/limits`,
      `POST ${HUB_URL}/api/limits:save`,
      `POST ${HUB_URL}/api/limits:reset`,
      `GET ${HUB_URL}/api/story-budget`,
      `POST ${HUB_URL}/api/story-budget:save`,
      `POST ${HUB_URL}/api/story-budget:reset`,
      `GET ${HUB_URL}/api/limits/model-select`,
      `POST ${HUB_URL}/api/limits/model-select:save`,
      `POST ${HUB_URL}/api/limits/model-select:reset`,
      `GET ${HUB_URL}/api/repo-settings`,
      `POST ${HUB_URL}/api/repo-settings:switch`,
      `GET ${HUB_URL}/api/repos/autostart`,
      `POST ${HUB_URL}/api/repos/autostart:save`,
      `GET ${HUB_URL}/api/repos/autostart`,
      `GET ${HUB_URL}/api/templates?project=${encodeURIComponent('/work/app')}`,
      `POST ${HUB_URL}/api/templates:save`,
      `POST ${HUB_URL}/api/templates:reset`,
      `GET ${HUB_URL}/api/views`,
      `POST ${HUB_URL}/api/views:save`,
      `POST ${HUB_URL}/api/views:delete`,
      `POST ${HUB_URL}/api/views:share`,
    ])
    const bodies = (fetchMock.mock.calls as Array<[string, RequestInit | undefined]>).filter(([, init]) => init?.method === 'POST').map(([url, init]) => [url.replace(HUB_URL, ''), JSON.parse(String(init?.body))])
    expect(bodies).toEqual([
      ['/api/limits:save', { machine: { maxThreads: 6 } }],
      ['/api/limits:reset', {}],
      ['/api/story-budget:save', { launches: 8, turns: 50, hours: 72 }],
      ['/api/story-budget:reset', {}],
      ['/api/limits/model-select:save', { threshold: 55 }],
      ['/api/limits/model-select:reset', {}],
      ['/api/repo-settings:switch', { repo: 'acme/app', enabled: false }],
      ['/api/repos/autostart:save', { repos: ['acme/app'] }],
      ['/api/templates:save', { action: 'start', text: 'Work {{id}}' }],
      ['/api/templates:reset', { action: 'start' }],
      ['/api/views:save', { name: 'mine', ...view }],
      ['/api/views:delete', { name: 'mine', source: 'shared' }],
      ['/api/views:share', { name: 'mine' }],
    ])
    for (const [, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) expect(new Headers(init.headers).get('authorization')).toBe('Bearer hub-token')
  })

  it('throws the hub message when a card write is refused', async () => {
    const { settingsApi } = await apis(true)
    fetchMock.mockResolvedValueOnce(json({ name: 'BadRequest', message: 'machine.maxThreads: too small', code: 400 }, 400))
    await expect(settingsApi.saveLimits({ machine: { maxThreads: 0 } })).rejects.toThrow('machine.maxThreads: too small')
  })
})

describe('with no hub in the page shell', () => {
  it('keeps the bridge routes', async () => {
    const { settingsApi, viewsApi } = await apis(false)
    fetchMock.mockResolvedValueOnce(json({ projects: [] }))
    await settingsApi.projects()
    fetchMock.mockResolvedValueOnce(json({}))
    await settingsApi.loadPrefs()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await settingsApi.savePref('picker.groupBy', 'repo')
    fetchMock.mockResolvedValueOnce(json({ role: 'maintainer' }))
    await settingsApi.viewer()
    fetchMock.mockResolvedValueOnce(json({ role: 'maintainer' }))
    await viewsApi.viewer()
    expect(requests()).toEqual(['GET /api/repos/projects', 'GET /api/me/prefs', 'PUT /api/me/prefs/picker.groupBy', 'GET /api/me/viewer', 'GET /api/me/viewer'])
  })
  it('keeps the bridge routes for the limits, model-select, repo, autostart-repo, template and view cards', async () => {
    const { settingsApi, viewsApi } = await apis(false)
    const ok = (): Response => new Response(null, { status: 204 })
    fetchMock.mockResolvedValueOnce(json({}))
    await settingsApi.limits()
    fetchMock.mockResolvedValueOnce(json({}))
    await settingsApi.saveLimits({})
    fetchMock.mockResolvedValueOnce(ok())
    await settingsApi.resetLimits()
    fetchMock.mockResolvedValueOnce(json({}))
    await settingsApi.modelSelect()
    fetchMock.mockResolvedValueOnce(json({ warnings: [] }))
    await settingsApi.saveModelSelect({})
    fetchMock.mockResolvedValueOnce(ok())
    await settingsApi.resetModelSelect()
    fetchMock.mockResolvedValueOnce(json([]))
    await settingsApi.repos()
    fetchMock.mockResolvedValueOnce(json([]))
    await settingsApi.setRepoEnabled('acme/app', true)
    fetchMock.mockResolvedValueOnce(json({ set: false, repos: [] }))
    await settingsApi.autostartRepos()
    fetchMock.mockResolvedValueOnce(json({ ok: true }))
    fetchMock.mockResolvedValueOnce(json({ set: false, repos: [] }))
    await settingsApi.saveAutostartRepos([])
    fetchMock.mockResolvedValueOnce(json({ repo: null, templates: [] }))
    await settingsApi.templates('/work/app')
    fetchMock.mockResolvedValueOnce(ok())
    await settingsApi.save('start', 'x')
    fetchMock.mockResolvedValueOnce(ok())
    await settingsApi.remove('start')
    fetchMock.mockResolvedValueOnce(json({ views: [] }))
    await viewsApi.list()
    fetchMock.mockResolvedValueOnce(ok())
    await viewsApi.save('mine', { view: null, viewEpic: null, groupBy: 'state', sort: null, filter: '' })
    fetchMock.mockResolvedValueOnce(ok())
    await viewsApi.remove('mine', 'shared')
    fetchMock.mockResolvedValueOnce(ok())
    await viewsApi.publish('mine')
    expect(requests()).toEqual([
      'GET /api/limits',
      'PUT /api/limits',
      'DELETE /api/limits',
      'GET /api/limits/model-select',
      'PUT /api/limits/model-select',
      'DELETE /api/limits/model-select',
      'GET /api/repos',
      'PUT /api/repos/acme/app',
      'GET /api/repos/autostart',
      'PUT /api/repos/autostart',
      'GET /api/repos/autostart',
      `GET /api/templates?project=${encodeURIComponent('/work/app')}`,
      'PUT /api/templates/start',
      'DELETE /api/templates/start',
      'GET /api/views',
      'PUT /api/views/mine',
      'DELETE /api/views/mine?source=shared',
      'POST /api/views/mine/publish',
    ])
  })
})

describe('the setup page client (docketship#2347)', () => {
  it('reads the setup view and the story budget with GET and writes with the `:verb` paths', async () => {
    document.head.innerHTML = `<script type="application/json" id="picker-hub-config">${JSON.stringify({ url: HUB_URL, token: 'hub-token' })}</script>`
    vi.resetModules()
    const { pageHubSettings } = await import('../../src/page/hub-settings.js')
    const hub = pageHubSettings()
    expect(hub).not.toBeNull()
    fetchMock.mockResolvedValueOnce(json({ completedAt: null }))
    expect(await hub?.setup()).toEqual({ completedAt: null })
    fetchMock.mockResolvedValueOnce(json({ limits: { launches: 8, turns: 50, hours: 72 } }))
    await hub?.storyBudget()
    fetchMock.mockResolvedValueOnce(json({ limits: { launches: 8, turns: 20, hours: 72 } }))
    await hub?.saveStoryBudget({ turns: 20 })
    fetchMock.mockResolvedValueOnce(json({ ok: true }))
    await hub?.resetStoryBudget()
    fetchMock.mockResolvedValueOnce(json({ ok: true, watching: ['acme/app'], completedAt: 'x' }))
    await hub?.setupGo(['acme/app'])
    expect(requests()).toEqual([
      `GET ${HUB_URL}/api/setup-page`,
      `GET ${HUB_URL}/api/story-budget`,
      `POST ${HUB_URL}/api/story-budget:save`,
      `POST ${HUB_URL}/api/story-budget:reset`,
      `POST ${HUB_URL}/api/setup-page:go`,
    ])
    const bodies = (fetchMock.mock.calls as Array<[string, RequestInit | undefined]>).map(([, init]) => init?.body)
    expect(bodies[2]).toBe(JSON.stringify({ turns: 20 }))
    expect(bodies[4]).toBe(JSON.stringify({ repos: ['acme/app'] }))
  })

  it('lists browser sessions with GET /api/sessions and revokes one with POST /api/sessions/{id}:revoke (#3298)', async () => {
    document.head.innerHTML = `<script type="application/json" id="picker-hub-config">${JSON.stringify({ url: HUB_URL, token: 'hub-token' })}</script>`
    vi.resetModules()
    const { settingsApi } = await import('../../src/page/settings-api.js')
    const view = { id: 'f'.repeat(64), createdAt: '2026-11-13T10:00:00.000Z', lastSeenAt: '2026-11-13T10:00:00.000Z', userAgent: 'Safari', method: 'password', current: true }
    fetchMock.mockResolvedValueOnce(json({ sessions: [view] }))
    expect(await settingsApi.sessions?.()).toEqual([view])
    fetchMock.mockResolvedValueOnce(json({ id: view.id, revoked: true }))
    await settingsApi.revokeSession?.(view.id)
    expect(requests()).toEqual([`GET ${HUB_URL}/api/sessions`, `POST ${HUB_URL}/api/sessions/${view.id}:revoke`])
  })

  it('lists API tokens with GET /api/api-tokens, creates one with POST /api/api-tokens and revokes one with POST /api/api-tokens/{id}:revoke (#3373)', async () => {
    document.head.innerHTML = `<script type="application/json" id="picker-hub-config">${JSON.stringify({ url: HUB_URL, token: 'hub-token' })}</script>`
    vi.resetModules()
    const { settingsApi } = await import('../../src/page/settings-api.js')
    const view = { id: 'e'.repeat(64), name: 'ci script', scope: 'write', createdAt: '2026-12-03T10:00:00.000Z' }
    fetchMock.mockResolvedValueOnce(json({ tokens: [view] }))
    expect(await settingsApi.apiTokens?.()).toEqual([view])
    fetchMock.mockResolvedValueOnce(json({ ...view, token: 'dsk_abc' }, 201))
    expect(await settingsApi.createApiToken?.('ci script', 'write')).toEqual({ ...view, token: 'dsk_abc' })
    fetchMock.mockResolvedValueOnce(json({ id: view.id, revoked: true }))
    await settingsApi.revokeApiToken?.(view.id)
    expect(requests()).toEqual([`GET ${HUB_URL}/api/api-tokens`, `POST ${HUB_URL}/api/api-tokens`, `POST ${HUB_URL}/api/api-tokens/${view.id}:revoke`])
    const calls = fetchMock.mock.calls as Array<[string, RequestInit | undefined]>
    expect(calls[1]?.[1]?.body).toBe(JSON.stringify({ name: 'ci script', scope: 'write' }))
  })

  it('surfaces the hub text when an API token create is refused (#3373)', async () => {
    document.head.innerHTML = `<script type="application/json" id="picker-hub-config">${JSON.stringify({ url: HUB_URL, token: 'hub-token' })}</script>`
    vi.resetModules()
    const { settingsApi } = await import('../../src/page/settings-api.js')
    fetchMock.mockResolvedValueOnce(json({ error: 'body needs a name string and a scope of read or write' }, 400))
    await expect(settingsApi.createApiToken?.('', 'read')).rejects.toThrow('body needs a name string')
  })

  it('reads no API tokens and refuses a create when the page shell names no hub (#3373)', async () => {
    const { settingsApi } = await apis(false)
    expect(await settingsApi.apiTokens?.()).toBeNull()
    await expect(settingsApi.createApiToken?.('ci script', 'read')).rejects.toThrow('API tokens are kept by the hub')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reads the passkey count with GET /account/passkey, then registers with POST /account/passkey/options and POST /account/passkey, all with the hub token (#3370)', async () => {
    document.head.innerHTML = `<script type="application/json" id="picker-hub-config">${JSON.stringify({ url: HUB_URL, token: 'hub-token' })}</script>`
    const bytes = (...n: number[]): ArrayBuffer => new Uint8Array(n).buffer
    const create = vi.fn(async () => ({
      id: 'cred-1',
      rawId: bytes(1, 2, 3),
      type: 'public-key',
      authenticatorAttachment: 'platform',
      getClientExtensionResults: () => ({}),
      response: { clientDataJSON: bytes(4, 5), attestationObject: bytes(6, 7), getTransports: () => ['internal'] },
    }))
    vi.stubGlobal('navigator', { credentials: { create } })
    vi.resetModules()
    const { settingsApi } = await import('../../src/page/settings-api.js')
    fetchMock.mockResolvedValueOnce(json({ count: 1, configured: true }))
    expect(await settingsApi.passkeys?.()).toEqual({ count: 1, configured: true })
    // 'AQID' is base64url for the bytes 1,2,3; the options carry the challenge and user id the same way.
    fetchMock.mockResolvedValueOnce(json({ challenge: 'AQID', rp: { name: 'docketship', id: 'hub.example.test' }, user: { id: 'BAUG', name: 'owner', displayName: 'owner' }, pubKeyCredParams: [], excludeCredentials: [{ id: 'BwgJ', type: 'public-key' }] }))
    fetchMock.mockResolvedValueOnce(json({ ok: true }, 201))
    await settingsApi.registerPasskey?.()
    expect(requests()).toEqual([`GET ${HUB_URL}/account/passkey`, `POST ${HUB_URL}/account/passkey/options`, `POST ${HUB_URL}/account/passkey`])
    const calls = fetchMock.mock.calls as Array<[string, RequestInit | undefined]>
    for (const [, init] of calls) expect((init?.headers as Record<string, string>).authorization).toBe('Bearer hub-token')
    const options = (create.mock.calls as unknown as Array<[{ publicKey: { challenge: Uint8Array; user: { id: Uint8Array }; excludeCredentials: Array<{ id: Uint8Array }> } }]>)[0]?.[0].publicKey
    expect([...(options?.challenge ?? [])]).toEqual([1, 2, 3])
    expect([...(options?.user.id ?? [])]).toEqual([4, 5, 6])
    expect([...(options?.excludeCredentials[0]?.id ?? [])]).toEqual([7, 8, 9])
    const sent = JSON.parse(String(calls[2]?.[1]?.body)) as { response: { id: string; rawId: string; response: { clientDataJSON: string; attestationObject: string; transports: string[] } } }
    expect(sent.response).toMatchObject({ id: 'cred-1', rawId: 'AQID', response: { clientDataJSON: 'BAU', attestationObject: 'Bgc', transports: ['internal'] } })
    vi.unstubAllGlobals()
  })

  it('rejects a registration with the hub\'s own words when the options route answers 404 (#3370)', async () => {
    document.head.innerHTML = `<script type="application/json" id="picker-hub-config">${JSON.stringify({ url: HUB_URL, token: 'hub-token' })}</script>`
    vi.resetModules()
    const { settingsApi } = await import('../../src/page/settings-api.js')
    fetchMock.mockResolvedValueOnce(new Response('hub.origin is not configured, so no passkey can be registered', { status: 404, headers: { 'content-type': 'text/plain' } }))
    await expect(settingsApi.registerPasskey?.()).rejects.toThrow('hub.origin is not configured, so no passkey can be registered')
    expect(requests()).toEqual([`POST ${HUB_URL}/account/passkey/options`])
  })

  it('has no passkeys to list when the page shell names no hub (#3370)', async () => {
    const { settingsApi } = await apis(false)
    expect(await settingsApi.passkeys?.()).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reads no sessions when the page shell names no hub (#3298)', async () => {
    const { settingsApi } = await apis(false)
    expect(await settingsApi.sessions?.()).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('revokes one machine with POST /api/machines/{id}:revoke, the id percent-encoded (docketship#3163)', async () => {
    document.head.innerHTML = `<script type="application/json" id="picker-hub-config">${JSON.stringify({ url: HUB_URL, token: 'hub-token' })}</script>`
    vi.resetModules()
    const { pageHubSettings } = await import('../../src/page/hub-settings.js')
    const hub = pageHubSettings()
    fetchMock.mockResolvedValueOnce(json({ machineId: 'my mac/1', tokens: 1, disconnected: true }))
    await hub?.revokeMachine('my mac/1')
    expect(requests()).toEqual([`POST ${HUB_URL}/api/machines/my%20mac%2F1:revoke`])
    fetchMock.mockResolvedValueOnce(json({ error: 'No machine ghost holds a token or a connection' }, 404))
    await expect(hub?.revokeMachine('ghost')).rejects.toThrow('No machine ghost holds a token or a connection')
  })
})
