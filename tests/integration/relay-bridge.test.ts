// LIVE-7 (#138): the bridge half and the relay half against each other. relay.test.ts drives the relay with
// hand-written frames and relay-source.test.ts drives the source with hand-written frames, so a field renamed on one
// side passes both suites. Here the real relay (esbuild + Miniflare + a fake GitHub) feeds the real source, which
// was signed in by the real relay-login and built the way `createDeliveries` builds it in production.
// Contract: reqts/live-7-relay.md.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { relayLogin } from '../../src/github-app/relay-login.js'
import type { RelaySocketFactory } from '../../src/github-app/relay-source.js'
import { createDeliveries } from '../../src/github-app/relay-deliveries.js'
import type { Delivery, DeliverySink } from '../../src/producer/runtime/deliveries.js'
import { GITHUB_CLIENT_ID, startRelay, type RelayHarness } from '../helpers/relay-harness.js'
import { tmpDir } from '../helpers/tmp.js'
import { untilSaw } from '../helpers/until.js'

let relay: RelayHarness
let dir: string
const stops: Array<() => void> = []

beforeAll(async () => {
  relay = await startRelay()
  dir = tmpDir('relay-bridge-')
}, 60_000)

afterEach(async () => {
  for (const stop of stops.splice(0)) stop()
  await relay.closeBridges()
})

afterAll(async () => {
  await relay?.stop()
})

const DEVICE_CODE_URL = 'https://github.com/login/device/code'
const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token'

const reply = (body: unknown): Response => Response.json(body)

/**
 * A `fetch` that plays github.com for the device flow and passes everything else (the relay's `POST /session`) to the
 * real `fetch`. The first token poll answers `authorization_pending`, as GitHub does until the user enters the code.
 */
function deviceFlowShim(grant: { accessToken: string; refreshToken: string }) {
  const seen = { deviceCodes: 0, polls: 0, passed: [] as string[] }
  const deviceCode = 'device-code-1'
  const shim: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    const fields = new URLSearchParams(String(init?.body ?? ''))
    if (url === DEVICE_CODE_URL) {
      seen.deviceCodes += 1
      if (fields.get('client_id') !== GITHUB_CLIENT_ID) return reply({ error: 'incorrect_client_credentials' })
      // A short interval keeps the test quick; relayLogin sleeps `interval` seconds between polls on the real clock.
      return reply({ device_code: deviceCode, user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', interval: 0.01, expires_in: 900 })
    }
    if (url === ACCESS_TOKEN_URL) {
      seen.polls += 1
      if (fields.get('client_id') !== GITHUB_CLIENT_ID || fields.get('device_code') !== deviceCode || fields.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:device_code') {
        return reply({ error: 'incorrect_device_code' })
      }
      if (seen.polls === 1) return reply({ error: 'authorization_pending' })
      return reply({ access_token: grant.accessToken, refresh_token: grant.refreshToken, token_type: 'bearer', scope: '' })
    }
    seen.passed.push(url)
    return fetch(input, init)
  }
  return { shim, seen }
}

/** Runs `relayLogin` for `account` against the live relay; the session lands in a file under `dir`. */
async function signIn(account: { login: string; token: string }) {
  const sessionPath = join(dir, relay.uid('session'))
  const { shim, seen } = deviceFlowShim({ accessToken: account.token, refreshToken: `ghr_${account.login}` })
  const lines: string[] = []
  const { login } = await relayLogin({ relayUrl: relay.url, clientId: GITHUB_CLIENT_ID, sessionPath, log: (line) => lines.push(line), fetch: shim })
  return { sessionPath, login, seen, lines }
}

type Event = { kind: 'connected'; repos: string[] } | { kind: 'delivery'; delivery: Delivery }

function recordingSink() {
  const events: Event[] = []
  const sink: DeliverySink = {
    connected: (repos) => void events.push({ kind: 'connected', repos: [...repos] }),
    delivery: (delivery) => void events.push({ kind: 'delivery', delivery }),
  }
  const deliveries = (): Delivery[] => events.flatMap((event) => (event.kind === 'delivery' ? [event.delivery] : []))
  const connects = (): string[][] => events.flatMap((event) => (event.kind === 'connected' ? [[...event.repos].sort()] : []))
  return { sink, events, deliveries, connects }
}

/** The real global WebSocket, built the way the source's default builds it, with a handle on every socket it opens. */
function trackedSockets() {
  const opened: Array<{ url: string; ws: WebSocket }> = []
  const factory: RelaySocketFactory = (url, headers) => {
    // Node's WebSocket takes { headers }; the DOM typing offers only protocols.
    const ws: WebSocket = Reflect.construct(WebSocket, [url, { headers }])
    opened.push({ url, ws })
    return {
      send: (data) => ws.send(data),
      close: () => ws.close(),
      onMessage: (fn) => ws.addEventListener('message', (event) => fn(event.data)),
      onClose: (fn) => ws.addEventListener('close', (event) => fn(event.code)),
    }
  }
  return { factory, opened }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Builds the source the way `cli.ts` does: `createDeliveries` over a config whose `relay` block names the session file. */
function productionSource(sessionPath: string, logs: string[], socket?: RelaySocketFactory) {
  const source = createDeliveries(
    { relay: { url: relay.url, clientId: GITHUB_CLIENT_ID, sessionPath } },
    { log: (line) => logs.push(line), home: dir, ...(socket === undefined ? {} : { socket }) },
  )
  if (source === undefined) throw new Error(`createDeliveries returned no source; logs: ${logs.join(' | ')}`)
  return source
}

describe('relay-login, the relay and the relay source together', () => {
  it('signs a bridge in once through the device flow and streams it only deliveries for repos in its user installations', async () => {
    const org = relay.uid('org')
    const visible = [`${org}/api`, `${org}/web`, `${org}/docs`]
    const alice = relay.github.addAccount(relay.uid('alice'), [[`${org}/api`, `${org}/web`], [`${org}/docs`]])
    const login = await signIn(alice)

    expect(login.login).toBe(alice.login)
    expect(login.seen.deviceCodes).toBe(1)
    expect(login.seen.polls).toBe(2)
    expect(login.seen.passed).toEqual([`${relay.url}/session`])
    const saved = readFileSync(login.sessionPath, 'utf8').trim()
    expect(saved).not.toBe('')
    expect(saved).not.toBe(alice.token)

    const mark = relay.github.calls.length
    const logs: string[] = []
    const recorded = recordingSink()
    stops.push(productionSource(login.sessionPath, logs).connect(recorded.sink))

    await untilSaw('sink.connected', () => recorded.connects().length >= 1, () => `${JSON.stringify(recorded.events)}; logs: ${logs.join(' | ')}`)
    expect(recorded.connects()).toEqual([[...visible].sort()])
    const listing = relay.github.calls.slice(mark).filter((call) => call.path === '/user/installations')
    expect(listing.map((call) => call.token)).toEqual([alice.token])

    // The hidden delivery goes first: each POST answers 202 only after the relay has sent its frames, and one socket
    // keeps frame order, so once the visible delivery arrives the hidden one would already have.
    const [hidden, shown] = [relay.uid('hidden'), relay.uid('shown')]
    expect((await relay.deliver({ id: hidden, repo: `${org}-other/secret` })).status).toBe(202)
    expect((await relay.deliver({ id: shown, repo: `${org}/docs` })).status).toBe(202)

    await untilSaw('the visible delivery', () => recorded.deliveries().length >= 1, () => JSON.stringify(recorded.events))
    await pause(300)
    expect(recorded.deliveries()).toEqual([{ id: shown, repo: `${org}/docs`, event: 'push' }])
    expect(recorded.events.map((event) => event.kind)).toEqual(['connected', 'delivery'])
    expect(logs).toEqual([expect.stringMatching(new RegExp(`^relay: delivery ${shown} ${org}/docs at \\d{4}-`))])
  }, 60_000)

  it('replays to a reconnecting bridge every later delivery it may see, once and in order', async () => {
    const org = relay.uid('org')
    const bob = relay.github.addAccount(relay.uid('bob'), [[`${org}/api`, `${org}/web`]])
    const login = await signIn(bob)

    // The log holds one delivery before the bridge ever connects, so `ready.head` names it.
    const before = relay.uid('before')
    expect((await relay.deliver({ id: before, repo: `${org}/api` })).status).toBe(202)
    expect(relay.head).toBe(before)

    const logs: string[] = []
    const recorded = recordingSink()
    const tracked = trackedSockets()
    stops.push(productionSource(login.sessionPath, logs, tracked.factory).connect(recorded.sink))

    await untilSaw('the first sink.connected', () => recorded.connects().length >= 1, () => `${JSON.stringify(recorded.events)}; logs: ${logs.join(' | ')}`)
    expect(recorded.connects()).toEqual([[`${org}/api`, `${org}/web`]])
    // A fresh bridge asks for no replay, so the delivery logged before it connected does not reach the sink.
    expect(tracked.opened.map((socket) => new URL(socket.url).search)).toEqual([''])
    expect(recorded.deliveries()).toEqual([])

    // The test drops the socket, as a slept laptop loses it. The source reports the loss before it reconnects.
    tracked.opened[0]?.ws.close()
    await untilSaw('the disconnect', () => recorded.connects().length >= 2, () => `${JSON.stringify(recorded.events)}; logs: ${logs.join(' | ')}`)
    expect(recorded.connects()[1]).toEqual([])

    const [first, hidden, second] = [relay.uid('first'), relay.uid('hidden'), relay.uid('second')]
    expect((await relay.deliver({ id: first, repo: `${org}/api` })).status).toBe(202)
    expect((await relay.deliver({ id: hidden, repo: `${org}-other/secret` })).status).toBe(202)
    expect((await relay.deliver({ id: second, repo: `${org}/web` })).status).toBe(202)

    await untilSaw('the replayed deliveries', () => recorded.deliveries().length >= 2, () => `${JSON.stringify(recorded.events)}; logs: ${logs.join(' | ')}`)
    // A duplicate replay would arrive right behind the second delivery; 200 ms is room for it without padding the test.
    await pause(200)
    expect(recorded.deliveries()).toEqual([
      { id: first, repo: `${org}/api`, event: 'push' },
      { id: second, repo: `${org}/web`, event: 'push' },
    ])
    // Both deliveries arrived after the reconnect's `ready`, so they were replayed, not streamed live.
    expect(recorded.events.map((event) => event.kind)).toEqual(['connected', 'connected', 'connected', 'delivery', 'delivery'])
    expect(recorded.connects()[2]).toEqual([`${org}/api`, `${org}/web`])
    // The source adopted the head of the first `ready`, so the reconnect asked for everything after it.
    expect(tracked.opened).toHaveLength(2)
    expect(new URL(tracked.opened[1]?.url ?? '').searchParams.get('after')).toBe(before)
  }, 60_000)
})
