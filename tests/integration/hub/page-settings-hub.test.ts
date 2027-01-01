// docketship#2359: the page's settings client (src/page/hub-settings.ts) against the real hub over HTTP: prefs (read and write), providers, viewer, projects and the updater problem.
// The hub is the real app over in-memory stores; `shared` stands for the bridges' shared store, so a pref write is checked where a bridge would read it.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createTemplateOps } from '../../../src/templates/template-ops.js'
import { createViewOps } from '../../../src/templates/view-ops.js'
import { createHubSettings } from '../../../src/page/hub-settings.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { closePageHubs, PAGE_HUB_PROJECT, PAGE_HUB_TOKEN as TOKEN, pageHubSettingsOptions, startPageHub } from '../../helpers/page-hub.js'

const dirs: string[] = []
afterAll(async () => {
  await closePageHubs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function settingsHub(token = TOKEN) {
  const shared = createMemoryStateStore()
  const { base } = await startPageHub(pageHubSettingsOptions(shared))
  const sent: Array<{ method: string; path: string; authorization: string | null }> = []
  const recording: typeof fetch = (input, init) => {
    const url = new URL(String(input))
    sent.push({ method: init?.method ?? 'GET', path: `${url.pathname}${url.search}`, authorization: new Headers(init?.headers).get('authorization') })
    return fetch(input, init)
  }
  return { shared, sent, settings: createHubSettings({ url: base, token }, { fetch: recording }) }
}

describe('the page settings client against the hub', () => {
  it('reads the pref map the shared store holds, with the bearer token', async () => {
    const { shared, sent, settings } = await settingsHub()
    await shared.putRecords('prefs', { 'picker.groupBy': { value: 'epic' } })
    expect(await settings.loadPrefs()).toEqual({ 'picker.groupBy': 'epic' })
    expect(sent).toEqual([{ method: 'GET', path: '/api/me/prefs', authorization: `Bearer ${TOKEN}` }])
  })

  it('writes a pref with POST /api/me/prefs, and the value lands in the shared store key', async () => {
    const { shared, sent, settings } = await settingsHub()
    await settings.savePref('startEnvironment:acme/app', 'local')
    expect(sent).toEqual([{ method: 'POST', path: '/api/me/prefs', authorization: `Bearer ${TOKEN}` }])
    expect(await shared.getRecords('prefs', ['startEnvironment:acme/app'])).toEqual({ 'startEnvironment:acme/app': { value: 'local' } })
    expect(await settings.loadPrefs()).toEqual({ 'startEnvironment:acme/app': 'local' })
  })

  it('throws the hub message when a pref write is refused', async () => {
    const { settings } = await settingsHub()
    await expect(settings.savePref('autostart:repos', '[]')).rejects.toThrow(/repos\/autostart/)
  })

  it('reads the provider catalog for a project', async () => {
    const { sent, settings } = await settingsHub()
    const payload = await settings.loadProviders(PAGE_HUB_PROJECT)
    expect(payload.providers.map((p) => p.instanceId)).toEqual(['claude'])
    expect(payload.defaults).toEqual({ modelSelection: { instanceId: 'claude', model: 'opus' }, runtimeMode: 'auto' })
    expect(sent[0]?.path).toBe(`/api/limits/providers?project=${encodeURIComponent(PAGE_HUB_PROJECT)}`)
  })

  it('reads the viewer, the projects and the updater problem', async () => {
    const { settings } = await settingsHub()
    expect(await settings.loadViewer()).toEqual({ login: 'example-owner', role: 'maintainer', readOnly: false })
    expect((await settings.loadProjects()).map((p) => p.project)).toEqual([PAGE_HUB_PROJECT])
    expect(await settings.loadUpdaterProblem()).toBe('behind develop')
  })

  it('rejects every read with the hub status when the token is wrong', async () => {
    const { settings } = await settingsHub('wrong')
    await expect(settings.loadPrefs()).rejects.toMatchObject({ status: 401, message: 'A valid bearer token is required' })
    await expect(settings.loadViewer()).rejects.toMatchObject({ status: 401 })
  })
})

describe('the page settings client against the hub: the Settings cards (docketship#2360)', () => {
  async function cardsHub() {
    const shared = createMemoryStateStore()
    const dir = mkdtempSync(join(tmpdir(), 'page-cards-'))
    dirs.push(dir)
    const templates = createTemplateOps({ personalDir: join(dir, 'templates'), source: async () => [], repoOfProject: () => null })
    const views = createViewOps({ localConfigPath: join(dir, 'local.json') })
    const { base } = await startPageHub(pageHubSettingsOptions(shared, { templates, views }))
    return { shared, settings: createHubSettings({ url: base, token: TOKEN }) }
  }
  const key = async (shared: Awaited<ReturnType<typeof cardsHub>>['shared'], name: string): Promise<unknown> => ((await shared.getRecords('prefs', [name]))[name] as { value: string } | undefined)?.value

  it('saves limits and reads them back with the numbers in force', async () => {
    const { shared, settings } = await cardsHub()
    const saved = await settings.saveLimits({ machine: { maxThreads: 6 }, total: { maxThreads: 9 } })
    expect(saved.limits).toEqual({ machine: { maxThreads: 6 }, total: { maxThreads: 9 } })
    expect(await key(shared, 'settings:thread-limits:venus')).toBe('{"maxThreads":6}')
    expect((await settings.limits()).effective).toMatchObject({ machineMaxThreads: 6, totalMaxThreads: 9 })
    await settings.resetLimits()
    expect((await settings.limits()).limits).toEqual({})
  })

  it('throws the hub message for a refused limits save', async () => {
    const { settings } = await cardsHub()
    await expect(settings.saveLimits({ machine: { maxThreads: 0 } })).rejects.toThrow(/machine\.maxThreads/)
  })

  it('switches a repo off and saves the autostart list, then reads the list back', async () => {
    const { shared, settings } = await cardsHub()
    expect(await settings.setRepoEnabled('acme/app', false)).toMatchObject([{ repo: 'acme/app', enabled: false }])
    expect(await key(shared, 'repos:disabled')).toBe('["acme/app"]')
    expect(await settings.saveAutostartRepos(['acme/app'])).toMatchObject({ set: true, repos: [{ repo: 'acme/app', position: 0 }] })
    await expect(settings.saveAutostartRepos(['x/y'])).rejects.toThrow(/x\/y/)
  })

  it('saves and resets the model-select override', async () => {
    const { settings } = await cardsHub()
    expect(await settings.saveModelSelect({ threshold: 40 })).toMatchObject({ threshold: 40, overridden: true, warnings: [] })
    expect((await settings.modelSelect()).overridden).toBe(true)
    await settings.resetModelSelect()
    expect((await settings.modelSelect()).overridden).toBe(false)
  })

  it('saves a template and a personal view, and removes them', async () => {
    const { settings } = await cardsHub()
    await settings.saveTemplate('start', 'Work {{id}}')
    await settings.removeTemplate('start')
    const snapshot = { view: null, viewEpic: null, groupBy: 'state' as const, sort: null, filter: 'q' }
    await settings.saveView('mine', snapshot)
    expect(await settings.listViews()).toEqual([{ name: 'mine', ...snapshot, source: 'personal' }])
    await settings.removeView('mine', 'personal')
    expect(await settings.listViews()).toEqual([])
    expect((await settings.templates(PAGE_HUB_PROJECT)).templates.map((t) => t.action)).toContain('start')
  })
})
