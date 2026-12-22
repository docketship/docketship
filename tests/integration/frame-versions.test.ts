// reqts/frame-loader.md: the frame server's versions: the id a build has, the files each id serves, the builds it keeps for a fallback, and a preview sent from another machine.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createFrameApp } from '../../src/frame/serve.js'
import { tmpDir } from '../helpers/tmp.js'

const TOKEN = 'kiosk-token-0123456789'
const cookie = { cookie: `docketship-frame=${TOKEN}` }

function rig() {
  const root = tmpDir('frame-versions-')
  const assetsDir = join(root, 'dist')
  const keepDir = join(root, 'keep')
  let now = 1_000_000
  const build = (js: string): void => {
    mkdirSync(join(assetsDir, 'assets'), { recursive: true })
    writeFileSync(join(assetsDir, 'index.html'), '<html>')
    writeFileSync(join(assetsDir, 'assets/app.js'), js)
    writeFileSync(join(assetsDir, 'assets/app.css'), `/*${js}*/`)
  }
  const start = () => createFrameApp({ latest: () => null, assetsDir, keepDir, token: TOKEN, now: () => now })
  build('one')
  let app = start()
  const version = async (): Promise<string> => ((await (await app.request('/version', { headers: cookie })).json()) as { bundle: string }).bundle
  const js = async (id: string): Promise<string | number> => { const res = await app.request(`/b/${id}/app.js`, { headers: cookie }); return res.status === 200 ? await res.text() : res.status }
  return { assetsDir, build, version, js, app: () => app, restart: () => { app = start() }, pass: (ms: number) => { now += ms } }
}

describe('versions', () => {
  it('names the current build and serves its files under its own address, cached for good; / and /version are never cached', async () => {
    const r = rig()
    const id = await r.version()
    expect(id).toMatch(/^[0-9a-f]{16}$/)
    expect(await r.js(id)).toBe('one')
    expect((await r.app().request(`/b/${id}/app.css`, { headers: cookie })).headers.get('content-type')).toContain('text/css')
    expect((await r.app().request(`/b/${id}/app.js`, { headers: cookie })).headers.get('cache-control')).toContain('immutable')
    for (const path of ['/', '/version']) expect((await r.app().request(path, { headers: cookie })).headers.get('cache-control')).toBe('no-store')
  })

  it('keeps the last three builds across a restart, so a frame can go back to one', async () => {
    const r = rig()
    const ids: string[] = []
    for (const js of ['one', 'two', 'three', 'four']) { r.build(js); r.pass(1000); ids.push(await r.version()) }
    r.restart()
    expect(await Promise.all(ids.map(r.js))).toEqual([404, 'two', 'three', 'four'])
  })

  it('keeps answering with the last build while the next one is being written', async () => {
    const r = rig()
    const id = await r.version()
    rmSync(r.assetsDir, { recursive: true })
    expect(await r.version()).toBe(id)
    expect(await r.js(id)).toBe('one')
  })

  it.each(['../../etc/passwd', 'zzzz', '0123456789abcdef'])('answers 404 for the unknown id %s', async (id) => {
    expect(await rig().js(encodeURIComponent(id))).toBe(404)
  })

  it('needs the kiosk token for the version, the files and a preview', async () => {
    const { app } = rig()
    for (const [path, method] of [['/version', 'GET'], ['/b/0123456789abcdef/app.js', 'GET'], ['/preview', 'POST'], ['/preview', 'DELETE']] as const) expect((await app().request(path, { method })).status, path).toBe(401)
  })
})

describe('a preview', () => {
  const send = (r: ReturnType<typeof rig>, body: unknown) => r.app().request('/preview', { method: 'POST', headers: { ...cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) })

  it('takes over the version until it is deleted', async () => {
    const r = rig()
    const live = await r.version()
    const res = await send(r, { js: 'draft', css: 'x' })
    expect(res.status).toBe(200)
    const id = await r.version()
    expect(id).toMatch(/^p[0-9a-f]{16}$/)
    expect(await r.js(id)).toBe('draft')
    expect((await r.app().request('/preview', { method: 'DELETE', headers: cookie })).status).toBe(200)
    expect(await r.version()).toBe(live)
  })

  it('ends an hour after the last save, so a closed laptop cannot leave a draft on the wall', async () => {
    const r = rig()
    const live = await r.version()
    await send(r, { js: 'draft', css: 'x' })
    r.pass(59 * 60_000)
    expect(await r.version()).not.toBe(live)
    r.pass(2 * 60_000)
    expect(await r.version()).toBe(live)
  })

  it('refuses a body with no script, and one over 2 MB', async () => {
    const r = rig()
    expect((await send(r, { css: 'x' })).status).toBe(400)
    expect((await send(r, { js: 'x'.repeat(2 * 1024 * 1024 + 1), css: '' })).status).toBe(413)
  })
})
