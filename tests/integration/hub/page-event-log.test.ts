// The hub serves the page's Sentry DSN in the shell JSON and logs one line on receive and one on finish for each row verb the page presses,
// so the page's debug log (src/page/picker-log.ts) and the hub log correlate on the request id.
import { afterAll, describe, expect, it } from 'vitest'
import { closePageHubs, PAGE_HUB_TOKEN as TOKEN, startPageHub } from '../../helpers/page-hub.js'
import { hubLogin } from '../../helpers/hub-login.ts'

afterAll(closePageHubs)

const DSN = 'https://key@o1.ingest.sentry.io/42'

async function rig(sentryDsn?: string) {
  const lines: string[] = []
  const hub = await startPageHub({
    allowCommands: true,
    log: (line) => lines.push(line),
    page: { script: async () => '', style: async () => '', buildId: 'b1', ...(sentryDsn === undefined ? {} : { sentryDsn }) },
  })
  const login = await hubLogin(hub.base, TOKEN)
  const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? ''
  return { ...hub, lines, cookie }
}

const shellJson = (html: string): Record<string, unknown> => JSON.parse(/<script type="application\/json" id="picker-hub-config">(.*?)<\/script>/s.exec(html)?.[1] ?? 'null') as Record<string, unknown>

describe('the page shell', () => {
  it('carries sentryDsn in the hub config JSON when the hub has one', async () => {
    const r = await rig(DSN)
    const html = await (await fetch(`${r.base}/`, { headers: { cookie: r.cookie } })).text()
    expect(shellJson(html)).toEqual({ sameOrigin: true, sentryDsn: DSN })
  })

  it('leaves sentryDsn out when the hub has none', async () => {
    const r = await rig()
    const html = await (await fetch(`${r.base}/`, { headers: { cookie: r.cookie } })).text()
    expect(shellJson(html)).toEqual({ sameOrigin: true })
  })
})

describe('a row verb pressed from the page', () => {
  it('logs the press on receive and on finish with the X-Request-Id, the status and the duration', async () => {
    const r = await rig()
    const res = await fetch(`${r.base}/api/rows/${encodeURIComponent('story:acme/app#7')}:snooze`, {
      method: 'POST',
      headers: { cookie: r.cookie, origin: r.base, 'content-type': 'application/json', 'x-request-id': 'req-abc' },
      body: JSON.stringify({ until: null }),
    })
    const press = r.lines.filter((l) => l.startsWith('page press'))
    expect(press).toHaveLength(2)
    expect(press[0]).toBe('page press rows/story:acme/app#7:snooze req=req-abc received')
    expect(press[1]).toMatch(new RegExp(`^page press rows/story:acme/app#7:snooze req=req-abc -> ${res.status} in \\d+ms$`))
  })

  it('logs req=- when the page sent no X-Request-Id', async () => {
    const r = await rig()
    await fetch(`${r.base}/api/rows/${encodeURIComponent('story:acme/app#7')}:snooze`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{}' })
    expect(r.lines.find((l) => l.startsWith('page press'))).toContain('req=-')
  })

  it('does not log a plain read', async () => {
    const r = await rig()
    await fetch(`${r.base}/api/rows`, { headers: { authorization: `Bearer ${TOKEN}` } })
    expect(r.lines.filter((l) => l.startsWith('page press'))).toEqual([])
  })
})
