// docketship#2367: the hub connects to the relay by default when its own session file exists, logs when it does not, and holds the relay only while it owns the `relay:owner` lease.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigSchema } from '../../../src/config/config.js'
import type { RelaySocket } from '../../../src/github-app/relay-source.js'
import { HUB_RELAY_SESSION_PATH, hubRelaySource, type HubRelayOptions } from '../../../packages/hub/src/hub-relay.ts'
import { startHubServer } from '../../../packages/hub/src/serve.ts'
import { RELAY_OWNER_KEY } from '../../../packages/core/src/relay-owner.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { DeliverySink } from '../../../src/producer/runtime/deliveries.js'
import { realTmpDir } from '../../helpers/tmp.js'
import { until } from '../../helpers/until.js'

const BASE = { t3Url: 'http://127.0.0.1:3773', default: { modelSelection: { instanceId: 'claudeAgent', model: 'm' }, runtimeMode: 'full-access', interactionMode: 'default' } }
const sink: DeliverySink = { connected: () => undefined, delivery: () => undefined }

function harness(over: { relay?: boolean; noRelay?: boolean; relaySession?: string; bridgeSession?: string; withRelayBlock?: boolean } = {}) {
  const dir = realTmpDir('hub-relay-')
  const bridgeSession = over.bridgeSession ?? join(dir, 'relay-session')
  const defaultSessionPath = join(dir, 'hub', 'relay-session')
  const config = ConfigSchema.parse({ ...BASE, ...(over.withRelayBlock === false ? {} : { relay: { url: 'https://relay.example.dev', clientId: 'Iv1.client', sessionPath: bridgeSession } }) })
  const opened: Array<{ url: string; headers: Record<string, string> }> = []
  const socket = (url: string, headers: Record<string, string>): RelaySocket => {
    opened.push({ url, headers })
    return { send: () => undefined, close: () => undefined, onMessage: () => undefined, onClose: () => undefined }
  }
  const store = createMemoryStateStore()
  const logs: string[] = []
  const errors: string[] = []
  const stops: Array<() => void> = []
  const run = (extra: Partial<HubRelayOptions> = {}) =>
    hubRelaySource({
      options: { relay: over.relay ?? false, noRelay: over.noRelay ?? false, relaySession: over.relaySession },
      config,
      store,
      holder: 'hub-1',
      log: (m) => logs.push(m),
      logError: (m) => errors.push(m),
      defaultSessionPath,
      socket,
      every: () => () => undefined,
      ...extra,
    })
  const writeSession = (path: string, text: string): void => {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, text, { mode: 0o600 })
  }
  return { dir, defaultSessionPath, bridgeSession, opened, store, logs, errors, stops, run, writeSession }
}

describe('hub relay default (docketship#2367)', () => {
  it('keeps the default session file in the hub subdirectory of the config dir, apart from the bridge file', () => {
    expect(HUB_RELAY_SESSION_PATH).toMatch(/\.config\/docketship\/hub\/relay-session$/)
  })

  it('connects to the relay with the hub session file when it exists and no flag is given', async () => {
    const h = harness()
    h.writeSession(h.defaultSessionPath, 'hub-sess\n')
    const result = h.run()
    expect(result.kind).toBe('on')
    if (result.kind !== 'on') return
    h.stops.push(result.source.connect(sink))
    await until(() => h.opened.length === 1)
    expect(new URL(h.opened[0]!.url).pathname).toBe('/bridge')
    expect(h.opened[0]!.headers).toEqual({ Authorization: 'Bearer hub-sess' })
    expect(await h.store.get(RELAY_OWNER_KEY)).toBe('hub-1')
    h.stops.forEach((stop) => stop())
  })

  it('runs without the relay and logs the path and the login command when no session file exists', () => {
    const h = harness()
    const result = h.run()
    expect(result.kind).toBe('off')
    expect(h.opened).toEqual([])
    expect(h.logs.join('\n')).toContain(h.defaultSessionPath)
    expect(h.logs.join('\n')).toContain('hub relay-login')
    expect(h.errors).toEqual([])
  })

  it('runs without the relay and logs why when the config has no relay block', () => {
    const h = harness({ withRelayBlock: false })
    h.writeSession(h.defaultSessionPath, 'hub-sess')
    expect(h.run().kind).toBe('off')
    expect(h.logs.join('\n')).toContain('relay block')
  })

  it('--no-relay keeps the relay off although the session file exists', () => {
    const h = harness({ noRelay: true })
    h.writeSession(h.defaultSessionPath, 'hub-sess')
    expect(h.run().kind).toBe('off')
    expect(h.logs.join('\n')).toContain('--no-relay')
    expect(h.opened).toEqual([])
  })

  it('--relay-session overrides the default path', async () => {
    const h = harness({ relay: true, relaySession: '' })
    const path = join(h.dir, 'other', 'session')
    h.writeSession(path, 'override-sess')
    h.writeSession(h.defaultSessionPath, 'default-sess')
    const result = h.run({ options: { relay: true, noRelay: false, relaySession: path } })
    expect(result.kind).toBe('on')
    if (result.kind !== 'on') return
    h.stops.push(result.source.connect(sink))
    await until(() => h.opened.length === 1)
    expect(h.opened[0]!.headers).toEqual({ Authorization: 'Bearer override-sess' })
    h.stops.forEach((stop) => stop())
  })

  it('--relay with no session file at the default path is an error naming the path', () => {
    const h = harness({ relay: true })
    const result = h.run()
    expect(result.kind).toBe('error')
    expect(h.errors.join('\n')).toContain(h.defaultSessionPath)
  })

  it('refuses the bridge session file as the hub session', () => {
    const h = harness({ relay: true })
    h.writeSession(h.bridgeSession, 'bridge-sess')
    const result = h.run({ options: { relay: true, noRelay: false, relaySession: h.bridgeSession } })
    expect(result.kind).toBe('error')
    expect(h.errors.join('\n')).toContain("bridge's own session file")
  })

  it('does not connect while another process holds relay:owner, and connects once that lease is gone', async () => {
    const h = harness()
    h.writeSession(h.defaultSessionPath, 'hub-sess')
    expect(await h.store.claimLease(RELAY_OWNER_KEY, 'hub-2', 30_000)).toBe(true)
    let poll: () => void = () => undefined
    const result = h.run({ every: (fn) => ((poll = fn), () => undefined) })
    if (result.kind !== 'on') throw new Error('expected the relay on')
    h.stops.push(result.source.connect(sink))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(h.opened).toEqual([])
    await h.store.releaseLease(RELAY_OWNER_KEY, 'hub-2')
    poll()
    await until(() => h.opened.length === 1)
    expect(await h.store.get(RELAY_OWNER_KEY)).toBe('hub-1')
    h.stops.forEach((stop) => stop())
  })
})

describe('hub stop releases the relay owner lease (docketship#3015)', () => {
  /** The harness store, noting for each `close` whether `relay:owner` was already gone. */
  function closeWatch(store: ReturnType<typeof createMemoryStateStore>) {
    const closes: Array<{ keyAtClose: string | undefined }> = []
    const watched = new Proxy(store, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop)
        if (prop !== 'close' || typeof value !== 'function') return value
        return async () => {
          const held = await target.get(RELAY_OWNER_KEY)
          closes.push({ keyAtClose: typeof held === 'string' ? held : undefined })
          return value.call(target)
        }
      },
    })
    return { watched, closes }
  }

  it('deletes the relay owner key before the store closes, and a second hub on the same store takes the lease on its first claim', async () => {
    const h = harness()
    h.writeSession(h.defaultSessionPath, 'hub-sess')
    const { watched, closes } = closeWatch(h.store)
    const relay = h.run({ store: watched })
    if (relay.kind !== 'on') throw new Error('expected the relay on')
    const hub = await startHubServer({ port: 0, token: 'tok', version: 'test', store: watched, source: relay.source, relayLease: relay.lease, repos: () => [], log: () => undefined })
    await until(() => h.opened.length === 1)
    expect(await h.store.get(RELAY_OWNER_KEY)).toBe('hub-1')
    await hub.stop()
    expect(closes).toEqual([{ keyAtClose: undefined }])
    const next = h.run({ holder: 'hub-2' })
    if (next.kind !== 'on') throw new Error('expected the relay on')
    expect(await next.lease.tick()).toBe(true)
    expect(await h.store.get(RELAY_OWNER_KEY)).toBe('hub-2')
  })

  it('logs a failed release and still closes the store', async () => {
    const h = harness()
    h.writeSession(h.defaultSessionPath, 'hub-sess')
    const { watched, closes } = closeWatch(h.store)
    const relay = h.run({ store: watched })
    if (relay.kind !== 'on') throw new Error('expected the relay on')
    const logs: string[] = []
    const hub = await startHubServer({ port: 0, token: 'tok', version: 'test', store: watched, source: relay.source, relayLease: { release: () => Promise.reject(new Error("Stream isn't writeable")) }, repos: () => [], log: (m) => logs.push(m) })
    await hub.stop()
    expect(closes).toHaveLength(1)
    expect(logs.join('\n')).toContain("relay owner lease release failed: Stream isn't writeable")
  })
})
