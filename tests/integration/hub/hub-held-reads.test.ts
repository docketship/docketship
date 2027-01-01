// docketship#2762: the page's seven slow reads (`/api/limits/providers`, `/api/system/health`, `/api/me/prefs`, `/api/system/activity`, `/api/views`, `/api/me/viewer`, `/api/system/updater`) answer from state the hub holds.
// Every store call and every source behind them takes SLOW_MS here, the way Redis on Alpha does while the hub is busy. After one cold read each, a read returns in well under that, and a source
// that changed shows on a later read once the background refresh has finished. A browser reads on its session cookie, so each request here carries one.
import { afterEach, describe, expect, it } from 'vitest'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { StateStore } from '../../../src/state/state-store.js'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { hubLogin } from '../../helpers/hub-login.ts'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const START = Date.parse('2026-11-07T12:00:00.000Z')
const SLOW_MS = 400
const FAST_MS = 300
const READS = ['/api/limits/providers?project=%2Fwork%2Fapp', '/api/system/health', '/api/me/prefs', '/api/system/activity', '/api/views', '/api/me/viewer', '/api/system/updater'] as const

const hubs: RunningHub[] = []
afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.stop()
})

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** `inner` with every promise-returning call delayed by SLOW_MS while armed, and counted. */
function slowStore(inner: StateStore): { store: StateStore; arm(): void; calls(): number } {
  let armed = false
  let calls = 0
  const store = new Proxy(inner, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(target, args)
        if (!armed || !(result instanceof Promise)) return result
        calls += 1
        return sleep(SLOW_MS).then(() => result)
      }
    },
  })
  return { store, arm: () => { armed = true }, calls: () => calls }
}

async function start() {
  const raw = createMemoryStateStore()
  const slow = slowStore(raw)
  const clock = { at: START }
  const sources = { policy: 0, access: 0 }
  let armedSources = false
  const hub = await startHubServer({
    port: 0, token: TOKEN, version: 'test', store: slow.store, repos: () => [REPO], log: () => undefined, ledgerPollMs: 60_000, allowCommands: true, writeSamples: true,
    now: () => clock.at, rows: { now: () => new Date(clock.at), projects: () => [{ dir: '/work/app', repo: REPO }] },
    page: { script: async () => 'x', style: async () => 'x', buildId: 'b' },
    launch: {
      defaultMachine: 'alpha',
      config: { default: { modelSelection: { instanceId: 'claude', model: 'opus' }, runtimeMode: 'full-access', interactionMode: 'default', baseBranch: 'develop' }, projects: {}, providers: [], maxThreads: 4 },
      modelPolicy: async () => {
        sources.policy += 1
        if (armedSources) await sleep(SLOW_MS)
        return { modelSelection: { instanceId: 'claude', model: 'opus' }, policyModel: 'opus' }
      },
    },
    settings: {
      access: async () => {
        sources.access += 1
        if (armedSources) await sleep(SLOW_MS)
        return { login: 'example-owner', role: 'maintainer' as const, readOnly: false }
      },
      views: { list: () => [], save: () => undefined, remove: async () => undefined, publish: async () => undefined },
    },
  } as unknown as Parameters<typeof startHubServer>[0])
  hubs.push(hub)
  const login = await hubLogin(hub.url, TOKEN)
  const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? ''
  const get = (path: string): Promise<Response> => fetch(`${hub.url}${path}`, { headers: { cookie } })
  return { hub, raw, slow, clock, sources, get, armSources: () => { armedSources = true } }
}

describe('the page reads answer from held state (#2762)', () => {
  it('answers each of the seven reads in under 300 ms while every store call and source takes 400 ms', async () => {
    const rig = await start()
    for (const path of READS) expect((await rig.get(path)).status, `cold ${path}`).toBe(200)
    rig.slow.arm()
    rig.armSources()
    rig.clock.at += 60 * 60_000
    const timings: Record<string, number> = {}
    for (const path of READS) {
      const started = performance.now()
      const res = await rig.get(path)
      timings[path] = Math.round(performance.now() - started)
      expect(res.status, path).toBe(200)
    }
    console.info(`held reads, ms: ${JSON.stringify(timings)}`)
    for (const path of READS) expect(timings[path], `${path} took ${timings[path]} ms`).toBeLessThan(FAST_MS)
  })

  it('shows a changed pref on a later read, after the background refresh, and a pref write shows at once', async () => {
    const rig = await start()
    expect(await (await rig.get('/api/me/prefs')).json()).toEqual({})
    rig.slow.arm()
    rig.clock.at += 60 * 60_000
    await rig.raw.putRecords('prefs', { 'picker.runtimeMode': { value: 'auto' } })
    expect(await (await rig.get('/api/me/prefs')).json()).toEqual({})
    let seen: unknown = {}
    for (let i = 0; i < 40 && Object.keys(seen as object).length === 0; i += 1) {
      await sleep(100)
      seen = await (await rig.get('/api/me/prefs')).json()
    }
    expect(seen).toEqual({ 'picker.runtimeMode': 'auto' })
    const write = await fetch(`${rig.hub.url}/api/me/prefs`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'picker.model', value: 'opus' }) })
    expect(write.status).toBe(201)
    expect(await (await rig.get('/api/me/prefs')).json()).toEqual({ 'picker.runtimeMode': 'auto', 'picker.model': 'opus' })
  })
})
