// HOSTED-5124 (#5124): GET /health on the relay Worker. An uptime checker reads it with no credential; the body names
// the relay, its version and a storage probe, and nothing about a repo, a login, a token or a session.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startRelay, type RelayHarness } from '../helpers/relay-harness.js'

let relay: RelayHarness
let broken: RelayHarness

beforeAll(async () => {
  relay = await startRelay()
  broken = await startRelay({ storageFault: true })
}, 60_000)

afterAll(async () => {
  await relay?.stop()
  await broken?.stop()
})

describe('GET /health', () => {
  it('answers 200 with the relay name, a version, the time and a passing storage probe', async () => {
    const response = await fetch(`${relay.url}/health`)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = (await response.json()) as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['name', 'now', 'ok', 'storage', 'version'])
    expect(body.ok).toBe(true)
    expect(body.name).toBe('docketship-relay')
    expect(body.storage).toBe('ok')
    expect(typeof body.version).toBe('string')
    expect(body.version).not.toBe('')
    expect(Number.isNaN(Date.parse(String(body.now)))).toBe(false)
  })

  it('holds no key named repos, login, token or session, even after a bridge signed in', async () => {
    const account = relay.github.addAccount(relay.uid('health'), [[`${relay.uid('org')}/api`]])
    await relay.signIn(account.token)
    const text = await (await fetch(`${relay.url}/health`)).text()
    for (const key of ['repos', 'login', 'token', 'session']) expect(Object.keys(JSON.parse(text) as object)).not.toContain(key)
    expect(text).not.toContain(account.login)
    expect(text).not.toContain(account.token)
  })

  it('answers 503 with ok false and storage error, and no error text, when the Durable Object storage throws', async () => {
    const response = await fetch(`${broken.url}/health`)
    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const text = await response.text()
    expect(JSON.parse(text)).toMatchObject({ ok: false, name: 'docketship-relay', storage: 'error' })
    expect(text).not.toMatch(/disk gone|storage fault|stack/i)
    expect(await broken.waitForLog(/health probe failed: .*disk gone/)).toContain('error')
  })

  it('answers HEAD with the same status and an empty body', async () => {
    const healthy = await fetch(`${relay.url}/health`, { method: 'HEAD' })
    expect(healthy.status).toBe(200)
    expect(await healthy.text()).toBe('')
    const failing = await fetch(`${broken.url}/health`, { method: 'HEAD' })
    expect(failing.status).toBe(503)
    expect(await failing.text()).toBe('')
  })

  it('needs no authorization header', async () => {
    const response = await fetch(`${relay.url}/health`, { headers: {} })
    expect(response.status).toBe(200)
  })
})
