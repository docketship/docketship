// reqts/frame-loader.md: `docketship frame preview` against a real frame server: the first send, a save, a build that fails, and the end.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { frameUrlOf, previewMain, runPreview, type PreviewDeps } from '../../src/frame/preview.js'
import { createFrameApp } from '../../src/frame/serve.js'
import { tmpDir } from '../helpers/tmp.js'

const TOKEN = 'kiosk-token-0123456789'

function rig(token = TOKEN) {
  const assetsDir = tmpDir('frame-preview-')
  mkdirSync(join(assetsDir, 'assets'))
  for (const file of ['index.html', 'assets/app.js', 'assets/app.css']) writeFileSync(join(assetsDir, file), 'live')
  const app = createFrameApp({ latest: () => null, assetsDir, token: TOKEN, now: () => 0 })
  const lines: string[] = []
  let save = (): void => undefined
  let stop = (): void => undefined
  let js: string | Error = 'draft 1'
  const deps: PreviewDeps = {
    out: (t) => void lines.push(t),
    err: (t) => void lines.push(t),
    fetch: (url, init) => Promise.resolve(app.request(String(url), init)),
    build: () => (js instanceof Error ? Promise.reject(js) : Promise.resolve({ js, css: '' })),
    watch: (changed) => { save = changed; return () => undefined },
    stopped: new Promise((resolve) => { stop = resolve }),
  }
  const shown = async (): Promise<string> => {
    const headers = { cookie: `docketship-frame=${TOKEN}` }
    const { bundle } = (await (await app.request('/version', { headers })).json()) as { bundle: string }
    return (await app.request(`/b/${bundle}/app.js`, { headers })).text()
  }
  return { lines, shown, write: (next: string | Error) => { js = next; save() }, stop: () => stop(), run: runPreview('http://frame.test', token, deps) }
}

describe('docketship frame preview', () => {
  it('shows this checkout\'s page, shows each save, and puts the live page back at the end', async () => {
    const r = rig()
    await expect.poll(r.shown).toBe('draft 1')
    r.write('draft 2')
    await expect.poll(r.shown).toBe('draft 2')
    r.stop()
    expect(await r.run).toBe(0)
    expect(await r.shown()).toBe('live')
  })

  it('keeps the last good draft up when a save does not build, and says why', async () => {
    const r = rig()
    await expect.poll(r.shown).toBe('draft 1')
    r.write(new Error('Unexpected "}"'))
    await expect.poll(() => r.lines.join('')).toContain('not sent: Unexpected "}"')
    expect(await r.shown()).toBe('draft 1')
    r.stop()
    await r.run
  })

  it('exits 1 naming the token when the server refuses it', async () => {
    const r = rig('wrong')
    expect(await r.run).toBe(1)
    expect(r.lines.join('')).toContain('refused the token')
  })

  it('finds the frame server beside the hub', () => {
    expect(frameUrlOf('https://hub.example.com:8977', 8975)).toBe('http://hub.example.com:8975')
  })

  it('exits 2 outside a checkout, with an unknown flag, and with nowhere to send', async () => {
    const lines: string[] = []
    const io = { out: (t: string) => void lines.push(t), err: (t: string) => void lines.push(t), fetch, hubUrl: 'http://hub.test:1', port: 8975, cwd: tmpDir('not-a-checkout-') }
    expect(await previewMain([], io)).toBe(2)
    expect(lines.join('')).toContain('holds no page source')
    expect(await previewMain(['--nope', 'x'], io)).toBe(2)
    expect(await previewMain([], { ...io, hubUrl: null })).toBe(2)
  })
})
