// FRAME-4 (#1470): the build step that writes the dashboard bundle under `<outDir>/frame/`, and the listener that serves it.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { transformSync } from 'esbuild'
import { beforeAll, describe, expect, it } from 'vitest'
import { buildFrameBundle } from '../../src/frame/build-bundle.js'
import { createFrameApp } from '../../src/frame/serve.js'
import { tmpDir } from '../helpers/tmp.js'

let outDir = ''
beforeAll(async () => {
  outDir = tmpDir('frame-bundle-')
  await buildFrameBundle(outDir)
})

const frameDir = (): string => join(outDir, 'frame')
const asset = (name: string): string => readFileSync(join(frameDir(), 'assets', name), 'utf8')

describe('buildFrameBundle', () => {
  it('writes index.html and assets/app.css and assets/app.js, nothing else', () => {
    expect(readdirSync(frameDir()).sort()).toEqual(['assets', 'index.html'])
    expect(readdirSync(join(frameDir(), 'assets')).sort()).toEqual(['app.css', 'app.js'])
  })

  it('weighs under 300 KB in total', () => {
    const bytes = ['index.html', 'assets/app.js', 'assets/app.css'].reduce((sum, file) => sum + statSync(join(frameDir(), file)).size, 0)
    expect(bytes).toBeLessThan(300 * 1024)
  })

  it('emits a script esbuild accepts at --target=chrome44', () => {
    expect(() => transformSync(asset('app.js'), { target: 'chrome44', loader: 'js' })).not.toThrow()
  })

  it.each(['display:grid', 'display: grid', 'var(--', 'gap:', 'async', 'await'])('keeps "%s" out of the built .js and .css, since the chrome44 target accepts it in CSS', (banned) => {
    expect(asset('app.js')).not.toContain(banned)
    expect(asset('app.css')).not.toContain(banned)
  })

  // docketship#3324: the chrome44 target lowers syntax and adds no runtime methods, so a call the WebView's engine lacks passes the check above and throws on the frame.
  it.each(['includes(', 'Object.assign', 'padStart', 'Array.from', 'Object.entries', 'URLSearchParams', '.find('])('keeps the runtime method "%s" out of the built .js, since Chrome 44 lacks it or the target check cannot see it', (banned) => {
    expect(asset('app.js')).not.toContain(banned)
  })

  it('shows the target check cannot see CSS Grid, variables or gap (the substring test above is the guard)', () => {
    const css = 'a { display: grid; gap: 4px; color: var(--x) }'
    expect(() => transformSync(css, { target: 'chrome44', loader: 'css' })).not.toThrow()
  })

  // reqts/frame-loader.md: the loader has to run when nothing else on the server does, so it travels inside index.html.
  it('writes the loader inside index.html, which links no other file', () => {
    const html = readFileSync(join(frameDir(), 'index.html'), 'utf8')
    expect(html).toContain('/version')
    expect(html).toContain('frameDrawn')
    expect(html).not.toContain('/* loader */')
    expect(html).not.toMatch(/<(?:script|link)[^>]* (?:src|href)=/)
    expect(html.match(/<\/script>/g)).toHaveLength(1)
  })

  it.each(['includes(', 'Object.assign', 'padStart', 'Array.from', 'Object.entries', 'URLSearchParams', '.find(', 'fetch(', '=>', 'const ', 'let '])('keeps "%s" out of the loader, which has to run on Chrome 44', (banned) => {
    expect(readFileSync(join(frameDir(), 'index.html'), 'utf8')).not.toContain(banned)
  })
})

describe('createFrameApp over the built bundle', () => {
  // #3322: every route but /probe needs the kiosk credential, so each request sends the cookie.
  const app = () => {
    const inner = createFrameApp({ latest: () => null, assetsDir: join(outDir, 'frame'), token: 'kiosk-token-0123456789' })
    return { request: (url: string, init: RequestInit = {}) => inner.request(url, { ...init, headers: { cookie: 'docketship-frame=kiosk-token-0123456789' } }) }
  }

  it('answers GET / with text/html', async () => {
    const res = await app().request('/')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(await res.text()).toContain('<div id="app">')
  })

  it('serves the script and stylesheet with their own content types', async () => {
    expect((await app().request('/assets/app.js')).headers.get('content-type')).toContain('javascript')
    expect((await app().request('/assets/app.css')).headers.get('content-type')).toContain('text/css')
  })
})
