// reqts/frame-one-grid.md: the wall frame drawn at 1280x800 in Chromium. The frame once cut its account table off beside a blank area, and jsdom has no layout to see that with.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildFrameBundle } from '../../src/frame/build-bundle.js'
import type { Frame } from '../../src/frame/build-frame.js'
import { chromiumInstalled } from '../helpers/browser-harness.js'
import { tmpDir } from '../helpers/tmp.js'

type Board = NonNullable<Frame['board']>
const scene = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'design', 'frame-busy.json'), 'utf8')) as { frame: Frame }
const machine = (scene.frame.board as Board).health.machines[0] as Board['health']['machines'][number]
const row = (bucket: 'now' | 'quick' | 'deep' | 'hands-on' | 'others', name: string, n: number[]) => ({ bucket, name, total: n.reduce((a, b) => a + b, 0), cells: n.map((v) => ({ n: v, tone: v === 0 ? ('zero' as const) : ('fresh' as const) })) })

function frameWith(opts: { machines: number; doNow: number; waiting: number }): Frame {
  const board = structuredClone(scene.frame.board) as Board
  board.health.machines = Array.from({ length: opts.machines }, (_, i) => ({ ...machine, name: `Longmachine-${i + 1}`, cpuPct: 100, memPct: 62 }))
  board.health.slots = { busy: 9, open: 3, reserved: 2, waiting: opts.waiting, note: '' }
  board.health.releasesHeld = 3
  board.needs.bugs = 8
  board.needs.matrix = { ages: ['', '', '', ''], rows: [row('now', 'Do now', [opts.doNow, 0, 0, 0]), row('quick', 'Quick', [10, 0, 1, 1]), row('deep', 'Deep', [3, 0, 0, 1]), row('hands-on', 'Hands-on', [2, 1, 4, 180]), row('others', 'not yours', [2, 1, 2, 4])] }
  const now = new Date().toISOString()
  return { ...scene.frame, asOf: now, health: { bridgeAsOf: now }, autostart: { localEnvId: 'alpha', machineSince: null, totalSince: null }, board }
}

describe.skipIf(!(await chromiumInstalled()))('the wall frame at 1280x800', () => {
  let browser: Browser
  let page: Page
  let frame: Frame
  beforeAll(async () => {
    const out = tmpDir('frame-fit-')
    await buildFrameBundle(out)
    browser = await (await import('playwright-core')).chromium.launch()
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url())
      if (url.hostname !== 'frame.test') return route.abort()
      if (url.pathname === '/frame.json') return route.fulfill({ json: frame })
      if (url.pathname === '/version') return route.fulfill({ json: { bundle: 'built' } })
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1).replace(/^b\/built\//, 'assets/')
      return route.fulfill({ body: readFileSync(join(out, 'frame', file)), contentType: file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'text/html' })
    })
  }, 60_000)
  afterAll(async () => { await browser?.close() })

  it.each([
    { machines: 1, doNow: 0, waiting: 0 },
    { machines: 2, doNow: 0, waiting: 20 },
    { machines: 2, doNow: 4, waiting: 40 },
    { machines: 5, doNow: 4, waiting: 90 },
  ])('cuts nothing off and lines every bar up: $machines machines, $doNow to do now, $waiting threads waiting', async (opts) => {
    frame = frameWith(opts)
    await page.goto('http://frame.test/')
    await page.waitForSelector('[data-card=today]')
    const seen = await page.evaluate(() => {
      const box = (e: Element) => e.getBoundingClientRect()
      const cut: string[] = []
      for (const panel of Array.from(document.querySelectorAll('[data-card], [data-zone=band]'))) {
        const outer = box(panel)
        for (const el of Array.from(panel.querySelectorAll('*'))) {
          const b = box(el)
          if (b.width > 0 && (b.right > outer.right + 1 || b.bottom > outer.bottom + 1 || b.top < outer.top - 1)) cut.push(`${panel.getAttribute('data-card')} ${el.className} ${Math.round(b.bottom - outer.bottom)}`)
          if (el.childElementCount === 0 && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) cut.push(`text ${el.textContent}`)
        }
      }
      const bars = Array.from(document.querySelectorAll('.bar')).map(box)
      const uniq = (xs: number[]) => Array.from(new Set(xs.map(Math.round)))
      return { cut, left: uniq(bars.map((b) => b.left)), right: uniq(bars.map((b) => b.right)), height: uniq(bars.map((b) => b.height)), bottom: Math.round(box(document.querySelector('[data-zone=numbers]') as Element).bottom) }
    })
    expect(seen).toEqual({ cut: [], left: [450], right: [1152], height: [28], bottom: 776 })
  })
})
