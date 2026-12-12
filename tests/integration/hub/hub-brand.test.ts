// The hub serves the docketship icons, web manifest and link-preview image with no session, and every HTML page it
// serves names them in `<head>`. See reqts/brand-meta.md.
import type { Server } from 'node:http'
import { inflateSync } from 'node:zlib'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp } from '../../../packages/hub/src/index.ts'
import { MARK_PATH } from '../../../src/page/v2/logo-mark-path.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { hubLogin } from '../../helpers/hub-login.ts'

const TOKEN = 'hub-secret-token-for-tests'
const ORIGIN = 'https://hub.example.test:8977'

const servers: Server[] = []
afterAll(() => Promise.all(servers.map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections() }))))

const start = async (extra: { origin?: string } = {}) => {
  const app = createHubApp({ token: TOKEN, version: '1', page: { script: async () => '', style: async () => '', buildId: 'b1', ...extra } })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return base
}

const pngSize = (bytes: Buffer): string => {
  expect(bytes.subarray(1, 4).toString('latin1')).toBe('PNG')
  return `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`
}

/** The middle of the light pixels (the d) in an 8-bit, non-interlaced PNG, as percentages of its size. */
const inkCentre = (png: Buffer): { x: number; y: number } => {
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  const channels = png.readUInt8(25) === 6 ? 4 : 3
  const data: Buffer[] = []
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12) {
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)))
  }
  const raw = inflateSync(Buffer.concat(data))
  const stride = width * channels
  const pixels = Buffer.alloc(stride * height)
  for (let row = 0; row < height; row++) {
    const filter = raw[row * (stride + 1)]
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? pixels[row * stride + i - channels]! : 0
      const up = row > 0 ? pixels[(row - 1) * stride + i]! : 0
      const corner = row > 0 && i >= channels ? pixels[(row - 1) * stride + i - channels]! : 0
      const guess = left + up - corner
      const [a, b, c] = [Math.abs(guess - left), Math.abs(guess - up), Math.abs(guess - corner)]
      const paeth = a <= b && a <= c ? left : b <= c ? up : corner
      const predicted = [0, left, up, (left + up) >> 1, paeth][filter!]!
      pixels[row * stride + i] = (raw[row * (stride + 1) + 1 + i]! + predicted) & 255
    }
  }
  const xs: number[] = []
  const ys: number[] = []
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (pixels[y * stride + x * channels]! > 128) { xs.push(x); ys.push(y) }
  const middle = (values: number[], size: number): number => ((values.reduce((a, b) => Math.min(a, b)) + values.reduce((a, b) => Math.max(a, b)) + 1) / 2 / size) * 100
  return { x: middle(xs, width), y: middle(ys, height) }
}

const asset = async (base: string, path: string) => {
  const res = await fetch(`${base}${path}`)
  return { status: res.status, type: res.headers.get('content-type'), cache: res.headers.get('cache-control'), body: Buffer.from(await res.arrayBuffer()) }
}

describe('the brand files the hub serves', () => {
  it.each([
    ['/apple-touch-icon.png', '180x180'],
    ['/icon-192.png', '192x192'],
    ['/icon-512.png', '512x512'],
    ['/icon-maskable-512.png', '512x512'],
    ['/og.png', '1200x630'],
  ])('serves %s as a %s PNG with no session', async (path, size) => {
    const answer = await asset(await start(), path)
    expect(answer.status).toBe(200)
    expect(answer.type).toBe('image/png')
    expect(answer.cache).toBe('public, max-age=86400')
    expect(pngSize(answer.body)).toBe(size)
  })

  it('serves /favicon.ico holding 16, 32 and 48 pixel images', async () => {
    const answer = await asset(await start(), '/favicon.ico')
    expect(answer.status).toBe(200)
    expect(answer.type).toBe('image/x-icon')
    const count = answer.body.readUInt16LE(4)
    expect(Array.from({ length: count }, (_, i) => answer.body.readUInt8(6 + i * 16)).sort((a, b) => a - b)).toEqual([16, 32, 48])
  })

  it('serves /favicon.svg drawing the header logo path', async () => {
    const answer = await asset(await start(), '/favicon.svg')
    expect(answer.status).toBe(200)
    expect(answer.type).toBe('image/svg+xml')
    expect(answer.body.toString('utf8')).toContain(`d="${MARK_PATH}"`)
  })

  // The ascender is thin, so a box-centred d looks low: the tab icon sits 4.75 grid units above box centre.
  it('lifts the d above box centre on a tile with 20-unit corners in /favicon.svg', async () => {
    const svg = (await asset(await start(), '/favicon.svg')).body.toString('utf8')
    const [, y, scale] = /translate\(\S+ (\S+)\) scale\((\S+)\)/.exec(svg) ?? []
    const above = Number(y) + 10 * Number(scale)
    const below = 100 - (Number(y) + 86 * Number(scale))
    expect(below - above).toBeCloseTo(9.75)
    expect(svg).toContain('rx="20"')
  })

  // A circle mask balances differently from a square: only the maskable icon moves the d left.
  it('shifts the d left in the maskable icon and not in the square icons', async () => {
    const base = await start()
    const centreX = async (path: string): Promise<number> => inkCentre((await asset(base, path)).body).x
    expect(await centreX('/icon-512.png')).toBeCloseTo(50, 0)
    expect(await centreX('/apple-touch-icon.png')).toBeCloseTo(50, 0)
    expect(await centreX('/icon-maskable-512.png')).toBeCloseTo(48.8, 0)
  })

  it('serves a web manifest whose every icon the hub serves at the size it names', async () => {
    const base = await start()
    const answer = await asset(base, '/site.webmanifest')
    expect(answer.status).toBe(200)
    expect(answer.type).toBe('application/manifest+json')
    const manifest = JSON.parse(answer.body.toString('utf8')) as { name: string; start_url: string; icons: { src: string; sizes: string }[] }
    expect(manifest.name).toBe('docketship')
    expect(manifest.start_url).toBe('/')
    expect(manifest.icons.length).toBe(3)
    for (const icon of manifest.icons) expect(pngSize((await asset(base, icon.src)).body), icon.src).toBe(icon.sizes)
  })

  it('answers HEAD for a brand file with no body', async () => {
    const res = await fetch(`${await start()}/favicon.svg`, { method: 'HEAD' })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('')
  })
})

const HEAD_TAGS = [
  '<meta name="description" content="Keeps your GitHub work moving with T3 Code threads while you are away">',
  '<meta name="application-name" content="docketship">',
  '<meta name="apple-mobile-web-app-title" content="docketship">',
  '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0a0a0a">',
  '<link rel="icon" href="/favicon.ico" sizes="32x32">',
  '<link rel="icon" href="/favicon.svg" type="image/svg+xml">',
  '<link rel="apple-touch-icon" href="/apple-touch-icon.png">',
  '<link rel="manifest" href="/site.webmanifest">',
  '<meta property="og:site_name" content="docketship">',
]

const pages = async (base: string): Promise<Record<string, string>> => {
  const anonymous = await (await fetch(`${base}/`)).text()
  const cookie = (await hubLogin(base, TOKEN)).headers.get('set-cookie')?.split(';')[0] ?? ''
  const read = async (path: string): Promise<string> => (await fetch(`${base}${path}`, { headers: { cookie } })).text()
  return { login: anonymous, shell: await read('/'), account: await read('/account') }
}

describe('the head of the pages the hub serves', () => {
  it('names the icons, manifest and description on the sign-in page, the app shell and /account', async () => {
    for (const [name, html] of Object.entries(await pages(await start()))) for (const tag of HEAD_TAGS) expect(html, name).toContain(tag)
  })

  it('titles each page for docketship', async () => {
    const html = await pages(await start())
    expect(html.login).toContain('<title>Sign in · docketship</title>')
    expect(html.shell).toContain('<title>docketship</title>')
    expect(html.account).toContain('<title>Sign-in methods · docketship</title>')
  })

  it('points the link preview at the hub origin when hub.origin is set', async () => {
    for (const [name, html] of Object.entries(await pages(await start({ origin: ORIGIN })))) {
      expect(html, name).toContain(`<meta property="og:image" content="${ORIGIN}/og.png">`)
      expect(html, name).toContain('<meta name="twitter:card" content="summary_large_image">')
    }
  })

  // A link-preview reader needs an absolute image URL, and only hub.origin gives the hub one.
  it('names no preview image when hub.origin is unset', async () => {
    for (const [name, html] of Object.entries(await pages(await start()))) {
      expect(html, name).not.toContain('og:image')
      expect(html, name).toContain('<meta name="twitter:card" content="summary">')
    }
  })
})
