// The page's browser blocks sends to Sentry's own host, so a hub-served page posts envelopes to /sentry-tunnel and the hub relays them.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp } from '../../../packages/hub/src/index.ts'
import { listenHub } from '../../helpers/hub-listen.js'
import { hubLogin } from '../../helpers/hub-login.ts'

const TOKEN = 'hub-secret-token-for-tests'
const DSN = 'https://publickey@o1.ingest.us.sentry.io/4242'
const servers: Server[] = []
afterAll(() => Promise.all(servers.map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections() }))))

async function rig(sentryDsn: string | undefined, status = 200) {
  const sent: { url: string; body: string }[] = []
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    page: {
      script: async () => '',
      style: async () => '',
      buildId: 'b1',
      ...(sentryDsn === undefined ? {} : { sentryDsn }),
      forwardEnvelope: async (url, body) => {
        sent.push({ url, body: body.toString('utf8') })
        return status
      },
    },
  })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return { base, sent }
}

const envelope = (dsn: string): string => `${JSON.stringify({ event_id: 'e1', dsn })}\n${JSON.stringify({ type: 'event' })}\n${JSON.stringify({ message: 'hi' })}`
const bearer = { Authorization: `Bearer ${TOKEN}` }
const post = (base: string, body: string, headers: Record<string, string> = bearer) => fetch(`${base}/sentry-tunnel`, { method: 'POST', headers: { 'content-type': 'text/plain', ...headers }, body })
/** The cookie a browser holds after signing in. */
const sessionCookie = async (base: string): Promise<string> => ((await hubLogin(base, TOKEN)).headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''

describe('POST /sentry-tunnel', () => {
  it('forwards a matching envelope once, with the same body, to the DSN project, for the bearer token', async () => {
    const r = await rig(DSN)
    const body = envelope(DSN)
    const res = await post(r.base, body)
    expect(res.status).toBe(200)
    expect(r.sent).toEqual([{ url: 'https://o1.ingest.us.sentry.io/api/4242/envelope/', body }])
  })

  it('answers with the status Sentry gave', async () => {
    const r = await rig(DSN, 429)
    expect((await post(r.base, envelope(DSN))).status).toBe(429)
  })

  it('answers 403 and forwards nothing when the envelope names another project or host', async () => {
    const r = await rig(DSN)
    expect((await post(r.base, envelope('https://k@o1.ingest.us.sentry.io/999'))).status).toBe(403)
    expect((await post(r.base, envelope('https://k@evil.example.com/4242'))).status).toBe(403)
    expect((await post(r.base, 'not json\n{}')).status).toBe(400)
    expect(r.sent).toEqual([])
  })

  it('answers 413 above 1 MB', async () => {
    const r = await rig(DSN)
    const res = await post(r.base, `${envelope(DSN)}\n${'x'.repeat(1024 * 1024)}`)
    expect(res.status).toBe(413)
    expect(r.sent).toEqual([])
  })

  it('answers 403 when the hub has no DSN', async () => {
    const r = await rig(undefined)
    expect((await post(r.base, envelope(DSN))).status).toBe(403)
    expect(r.sent).toEqual([])
  })

  it('answers 401 and forwards nothing to a request with no credential, a wrong bearer or no session', async () => {
    const r = await rig(DSN)
    expect((await post(r.base, envelope(DSN), {})).status).toBe(401)
    expect((await post(r.base, envelope(DSN), { Authorization: 'Bearer wrong' })).status).toBe(401)
    expect((await post(r.base, envelope(DSN), { cookie: '__Host-session=not-a-session' })).status).toBe(401)
    expect(r.sent).toEqual([])
  })

  it('forwards for a signed-in page whose Origin is the hub\'s own, and refuses the same cookie from a foreign Origin', async () => {
    const r = await rig(DSN)
    const cookie = await sessionCookie(r.base)
    expect((await post(r.base, envelope(DSN), { cookie, origin: r.base })).status).toBe(200)
    expect((await post(r.base, envelope(DSN), { cookie, origin: 'https://evil.example.com' })).status).toBe(401)
    expect(r.sent).toHaveLength(1)
  })
})
