// reqts/needs-card-visual-audit.md: `docketship card-audit snapshot` against the stubbed Needs page: one directory per card, each with both screenshots, both DOM records, the row and the card text.
// A machine without Chromium skips the file. The page and its API are stubbed in the browser context; no hub runs.
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Route } from 'playwright-core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runCardAuditSnapshot } from '../../src/cli/commands/card-audit-cli.js'
import { setOwner, type Owner } from '../../src/core/owner.js'
import { layoutCss } from '../../src/page/layout-css.js'
import { pageHtml } from '../../src/page/html.js'
import { themeCss } from '../../src/page/theme-css.js'
import { buildRow, OWNER_NAME, SHAPES } from '../fixtures/cards/shapes.js'
import { chromiumInstalled, buildPageBundle } from '../helpers/browser-harness.js'

const ORIGIN = 'https://needs.test'
/** One Hands-on card with a Run block and two others, so the page shows more than one bucket. */
const PICKED = ['story-answer-run-block', 'pr-mergeable', 'pr-verify-failed']
const runnable = await chromiumInstalled()
let previousOwner: Owner
let pageJs = ''
let pageCss = ''

const json = (route: Route, body: unknown): Promise<void> => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
const asset = (route: Route, body: string, contentType: string): Promise<void> => route.fulfill({ status: 200, contentType, body })

beforeAll(async () => {
  previousOwner = setOwner({ login: 'alex', name: OWNER_NAME })
  if (runnable) ({ js: pageJs, css: pageCss } = await buildPageBundle())
}, 300_000)

afterAll(() => {
  setOwner(previousOwner)
})

describe.skipIf(!runnable)('docketship card-audit snapshot', () => {
  it('writes a directory with both PNGs, both DOM records, the row and the text for each of three cards', async () => {
    const rows = SHAPES.filter((shape) => PICKED.includes(shape.slug)).map((shape, index) => ({ ...buildRow(shape, index), updatedAt: '2026-12-21T10:00:00Z' }))
    const outDir = mkdtempSync(join(tmpdir(), 'card-audit-snap-'))
    const out: string[] = []
    const err: string[] = []
    const stub = (route: Route): Promise<void> => {
      const path = new URL(route.request().url()).pathname
      if (path === '/needs') return asset(route, pageHtml(null, null, 'needs-test', undefined, null, false, 'same-origin'), 'text/html; charset=utf-8')
      if (path === '/page.js') return asset(route, pageJs, 'text/javascript; charset=utf-8')
      if (path === '/page.css') return asset(route, pageCss, 'text/css; charset=utf-8')
      if (path === '/layout.css') return asset(route, layoutCss(), 'text/css; charset=utf-8')
      if (path === '/theme.css') return asset(route, themeCss(), 'text/css; charset=utf-8')
      if (path === '/api/rows') return json(route, { data: rows })
      if (path === '/api/autostart-repos') return json(route, { repos: [] })
      return route.fulfill({ status: 404, contentType: 'application/json', body: '{"message":"no route"}' })
    }
    const fetchRows = (async () => new Response(JSON.stringify({ data: rows }), { status: 200 })) as unknown as typeof fetch
    const code = await runCardAuditSnapshot(['--out', outDir], {
      hub: { url: ORIGIN, token: '' }, fetch: fetchRows, now: () => Date.parse('2026-12-22T10:00:00Z'),
      out: (t) => void out.push(t), err: (t) => void err.push(t),
      prepareContext: async (context) => {
        await context.clock.setFixedTime(new Date('2026-12-22T10:00:00Z'))
        await context.route(`${ORIGIN}/**`, stub)
      },
    })
    expect({ code, err }).toEqual({ code: 0, err: [] })
    const run = join(outDir, '2026-12-22T10-00-00Z')
    const cards = readdirSync(join(run, 'cards'))
    expect(cards).toHaveLength(3)
    for (const slug of cards) {
      for (const file of ['390.png', '1280.png', 'dom-390.json', 'dom-1280.json', 'row.json', 'card.txt']) expect(existsSync(join(run, 'cards', slug, file))).toBe(true)
      expect(readFileSync(join(run, 'cards', slug, '390.png')).subarray(1, 4).toString()).toBe('PNG')
      const dom = JSON.parse(readFileSync(join(run, 'cards', slug, 'dom-390.json'), 'utf8')) as { elements: Array<{ role: string; text: string }> }
      // The crumb line and the ask header carry the repo and the issue number; V9 and V3 read them as role `other`.
      expect(dom.elements.some((e) => e.role === 'other' && e.text.includes('acme/widgets'))).toBe(true)
    }
    expect(out.join('')).toContain('3 cards')
    const buckets = new Set(cards.map((slug) => (JSON.parse(readFileSync(join(run, 'cards', slug, 'dom-390.json'), 'utf8')) as { bucket: string }).bucket))
    expect(buckets.size).toBe(2)
  }, 300_000)

  describe('against a hub that serves its page shell to a session cookie only', () => {
    let server: Server
    let base = ''
    let rowsStatus = 200
    let rows: unknown[] = []
    let pageJsRequests = 0
    let servedJs = ''
    const TOKEN = 'stub-token'

    beforeEach(() => {
      pageJsRequests = 0
      servedJs = pageJs
    })

    beforeAll(async () => {
      server = createServer((req, res) => {
        const path = new URL(req.url ?? '/', 'http://stub.invalid').pathname
        const send = (status: number, type: string, body: string): void => void res.writeHead(status, { 'content-type': type }).end(body)
        if (path === '/needs') return send(401, 'text/html', '<form action="/login" method="post"><input type="password" name="password"></form>')
        if (path === '/page.js') {
          pageJsRequests += 1
          return send(200, 'text/javascript', servedJs)
        }
        if (path === '/page.css') return send(200, 'text/css', pageCss)
        if (path === '/layout.css') return send(200, 'text/css', layoutCss())
        if (path === '/theme.css') return send(200, 'text/css', themeCss())
        if (path.startsWith('/api/') && req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, 'application/json', '{"message":"sign in"}')
        if (path === '/api/rows') return send(rowsStatus, 'application/json', JSON.stringify({ data: rows }))
        if (path === '/api/autostart-repos') return send(200, 'application/json', '{"repos":[]}')
        return send(404, 'application/json', '{"message":"no route"}')
      })
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    })

    afterAll(async () => {
      await new Promise<void>((done) => server.close(() => done()))
    })

    const run = async (fetchRows: unknown[], extra: string[] = []): Promise<{ code: number; out: string[]; err: string[]; outDir: string }> => {
      const out: string[] = []
      const err: string[] = []
      const outDir = mkdtempSync(join(tmpdir(), 'card-audit-auth-'))
      const fetchStub = (async () => new Response(JSON.stringify({ data: fetchRows }), { status: 200 })) as unknown as typeof fetch
      const code = await runCardAuditSnapshot(['--out', outDir, ...extra], {
        hub: { url: base, token: TOKEN }, fetch: fetchStub, now: () => Date.parse('2026-12-22T10:00:00Z'),
        out: (t) => void out.push(t), err: (t) => void err.push(t),
        prepareContext: async (context) => void (await context.clock.setFixedTime(new Date('2026-12-22T10:00:00Z'))),
      })
      return { code, out, err, outDir }
    }

    it('builds the shell itself and loads the cards with the bearer token when /needs answers 401', async () => {
      rowsStatus = 200
      rows = SHAPES.filter((shape) => PICKED.includes(shape.slug)).map((shape, index) => ({ ...buildRow(shape, index), updatedAt: '2026-12-21T10:00:00Z' }))
      const result = await run(rows)
      expect({ code: result.code, err: result.err }).toEqual({ code: 0, err: [] })
      expect(readdirSync(join(result.outDir, '2026-12-22T10-00-00Z', 'cards'))).toHaveLength(3)
    }, 300_000)

    it('fulfills page.js and page.css from --bundle, never asks the hub for them, and the cards still carry their row key', async () => {
      rowsStatus = 200
      rows = SHAPES.filter((shape) => PICKED.includes(shape.slug)).map((shape, index) => ({ ...buildRow(shape, index), updatedAt: '2026-12-21T10:00:00Z' }))
      servedJs = 'throw new Error("the hub bundle must not load")'
      const bundle = mkdtempSync(join(tmpdir(), 'card-audit-bundle-'))
      writeFileSync(join(bundle, 'page.js'), pageJs)
      writeFileSync(join(bundle, 'page.css'), pageCss)
      const result = await run(rows, ['--bundle', bundle])
      expect({ code: result.code, err: result.err }).toEqual({ code: 0, err: [] })
      expect(pageJsRequests).toBe(0)
      const runDir = join(result.outDir, '2026-12-22T10-00-00Z')
      expect(JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'))).toEqual({ bundle: `local:${bundle}` })
      const cards = readdirSync(join(runDir, 'cards'))
      expect(cards).toHaveLength(3)
      for (const slug of cards) expect((JSON.parse(readFileSync(join(runDir, 'cards', slug, 'dom-390.json'), 'utf8')) as { rowKey: string }).rowKey).not.toBe('')
    }, 300_000)

    it('records a live bundle in run.json when --bundle is absent', async () => {
      rowsStatus = 200
      rows = SHAPES.filter((shape) => PICKED.includes(shape.slug)).slice(0, 1).map((shape, index) => ({ ...buildRow(shape, index), updatedAt: '2026-12-21T10:00:00Z' }))
      const result = await run(rows)
      expect(JSON.parse(readFileSync(join(result.outDir, '2026-12-22T10-00-00Z', 'run.json'), 'utf8'))).toEqual({ bundle: 'live' })
      expect(pageJsRequests).toBeGreaterThan(0)
    }, 300_000)

    it('exits 1 with a warning when the page shows no card and the hub refuses its data', async () => {
      rowsStatus = 401
      rows = []
      const result = await run([])
      expect(result.code).toBe(1)
      expect(result.err).toContain('warning: the Needs page showed its sign-in form; no cards captured\n')
    }, 300_000)
  })
})
