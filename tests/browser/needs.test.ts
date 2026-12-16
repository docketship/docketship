// docketship#3189: the v2 /needs card in real Chromium at 390px and 1280px. A merge-hold card carries the thread's brief, the hub's facts and the held-path files with its options.
// Layout follows reqts/mockups/v2-subpages/needs*.html. Built and stubbed like the other browser tests; a machine without Chromium skips the file.
import type { Browser, Page, Route } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Decision } from '../../src/core/model.js'
import { layoutCss } from '../../src/page/layout-css.js'
import { pageHtml } from '../../src/page/html.js'
import { themeCss } from '../../src/page/theme-css.js'
import { chromiumInstalled, buildPageBundle } from '../helpers/browser-harness.js'

const ORIGIN = 'https://needs.test'
const HEAD = '6bb6a3f9c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6'

const runnable = await chromiumInstalled()

let browser: Browser
let pageJs = ''
let pageCss = ''

beforeAll(async () => {
  if (!runnable) return
  // One build per source state, shared by every browser spec (tests/helpers/browser-harness.ts).
  ;({ js: pageJs, css: pageCss } = await buildPageBundle())
  browser = await (await import('playwright-core')).chromium.launch()
}, 180_000)

afterAll(async () => {
  await browser?.close()
})

const json = (route: Route, body: unknown): Promise<void> => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
const asset = (route: Route, body: string, contentType: string): Promise<void> => route.fulfill({ status: 200, contentType, body })

const decision = (over: Partial<Decision> = {}, ci: 'success' | 'pending' = 'success'): Decision => ({
  question: 'Merge this PR? It touches services/releases/migrations/** and infra/**.',
  why: 'A merge hold stops it from merging itself, so it waits for your look.',
  options: [
    { op: 'merge', label: 'Merge', outcome: 'merge the PR now', ...(ci === 'success' ? {} : { disabled: `CI is ${ci} at 6bb6a3f` }) },
    { op: 'review', label: 'Start review', outcome: 'a thread reviews the PR and reports back' },
    { op: 'close-pr', label: 'Close PR', outcome: 'the PR closes unmerged, and its change does not land' },
  ],
  brief: {
    what: 'Adds migration 0042, which adds a nullable tag column to blobs.',
    why: 'The repo holds services/releases/migrations/** and infra/** for James.',
    evidence: 'CI green on 6bb6a3f9; 412 passed, 0 failed.',
    recommendation: 'Merge. The migration has no backfill and the column is nullable.',
    options: 'Merge lands the PR; Start review has a thread re-check it; Close PR drops it.',
  },
  facts: {
    ci: { state: ci, sha: HEAD },
    heldFiles: [{ path: 'services/releases/migrations/0042_add_tag.sql', added: 6, removed: 0 }, { path: 'infra/blobs/table.tf', added: 3, removed: 1 }],
    size: { files: 5, added: 41, removed: 7, truncated: false },
    createdAt: '2026-11-10T10:00:00Z',
    closes: ['story:acme/blobs#898'],
  },
  ...over,
})

async function openNeeds(width: number, d: Decision, extraOps: string[] = [], presses: Array<{ path: string; body: string }> = []): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: true })
  await context.clock.setFixedTime(new Date('2026-11-12T10:00:00Z'))
  const page = await context.newPage()
  const row = {
    key: 'pr:acme/blobs#898', repo: 'acme/blobs', kind: 'pr', title: 'feat: blobs get a tag', url: 'https://github.com/acme/blobs/pull/898', threadUrl: null, updatedAt: '2026-11-11T10:00:00Z',
    closes: ['story:acme/blobs#898'], presentation: { need: 'merge', label: 'Merge hold: touches infra/**', primary: 'merge', actions: [...d.options.map((o) => o.op), ...extraOps].map((op) => ({ op })), decision: d },
  }
  await page.route(`${ORIGIN}/**`, (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/needs') return asset(route, pageHtml(null, null, 'needs-test', undefined, null, false, 'same-origin'), 'text/html; charset=utf-8')
    if (path === '/page.js') return asset(route, pageJs, 'text/javascript; charset=utf-8')
    if (path === '/page.css') return asset(route, pageCss, 'text/css; charset=utf-8')
    if (path === '/layout.css') return asset(route, layoutCss(), 'text/css; charset=utf-8')
    if (path === '/theme.css') return asset(route, themeCss(), 'text/css; charset=utf-8')
    if (path === '/api/rows') return json(route, { data: [row] })
    if (path === '/api/autostart-repos') return json(route, { repos: [] })
    if (path.startsWith('/api/rows/') && route.request().method() === 'POST') { presses.push({ path, body: route.request().postData() ?? '' }); return json(route, { ok: true }) }
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"message":"needs test stub: no route"}' })
  })
  await page.goto(`${ORIGIN}/needs`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.v2-nd-grid', { timeout: 15_000 })
  return { page, close: () => context.close() }
}

const openFold = async (page: Page, id: string): Promise<void> => {
  await page.locator(`[data-fold="${id}"] > button`).click()
}
/** docketship#272: the options are radio cards; each reads as [label, held, why it is held]. */
const optionButtons = (page: Page): Promise<Array<[string, boolean, string | null]>> =>
  page.locator('[data-options] [role="radio"]').evaluateAll((els) => els.map((el) => [
    (el.querySelector('.v2-nd-opt-label')?.textContent ?? '').trim(), el.getAttribute('aria-disabled') === 'true', el.querySelector('[data-held]')?.textContent ?? null,
  ] as [string, boolean, string | null]))
const noSidewaysScroll = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)

describe.skipIf(!runnable)('the v2 needs card in Chromium (#3189)', () => {
  it('at 390px renders the brief sections, the held-path file list and the hub facts above enabled Merge, Start review and Close PR, with nothing scrolling sideways', async () => {
    const { page, close } = await openNeeds(390, decision())
    // A one-sentence What is the headline, so its section drops.
    expect(await page.locator('.v2-nd-headline').textContent()).toBe('Adds migration 0042, which adds a nullable tag column to blobs.')
    expect(await page.locator('[data-part="what"]').count()).toBe(0)
    expect(await page.locator('[data-part="why"]').count()).toBe(1)
    expect(await page.locator('[data-fold="evidence"]').count()).toBe(1)
    await openFold(page, 'held-paths')
    const held = await page.locator('[data-fold="held-paths"] > div > div').allTextContents()
    expect(held).toEqual(['services/releases/migrations/0042_add_tag.sql +6 −0', 'infra/blobs/table.tf +3 −1'])
    const facts = (await page.locator('[data-facts]').textContent()) ?? ''
    expect(facts).toContain('CI GREEN')
    expect(facts).toContain('6bb6a3f')
    expect(facts).toContain('5 files')
    expect(facts).toContain('+41')
    expect(facts).toContain('−7')
    expect(((await page.locator('.v2-nd-left').first().textContent()) ?? '')).toContain('1 D OLD')
    expect(((await page.locator('.v2-nd-left').first().textContent()) ?? '')).toContain('#898')
    expect((await optionButtons(page)).map(([label, disabled]) => [label, disabled])).toEqual([['Merge', false], ['Start review', false], ['Close PR', false]])
    // The facts and the held files sit above the buttons.
    const order = await page.evaluate(() => (document.querySelector('[data-facts]')!.compareDocumentPosition(document.querySelector('[data-options]')!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
    expect(order).toBe(true)
    expect(await noSidewaysScroll(page)).toBe(true)
    await close()
  }, 60_000)

  // The approved mockups: at desktop width the decision card is two columns, the context (headline, fact chips) on the left and the options on the right; at 390px it stays one column.
  it('at 1280px puts the facts and the options side by side; at 390px the options sit under the facts in one column', async () => {
    const rects = async (width: number) => {
      const { page, close } = await openNeeds(width, decision())
      const r = await page.evaluate(() => {
        const box = (s: string) => document.querySelector(s)!.getBoundingClientRect()
        return { headline: box('.v2-nd-headline'), options: box('[data-options]'), facts: box('[data-facts]'), grid: box('.v2-nd-grid'), left: box('.v2-nd-left'), right: box('.v2-nd-right'), scroll: document.documentElement.scrollWidth }
      })
      await close()
      return r
    }
    const wide = await rects(1280)
    expect(wide.grid.width).toBeGreaterThan(900)
    expect(wide.right.left).toBeGreaterThanOrEqual(wide.left.right)
    expect(wide.options.left).toBeGreaterThanOrEqual(wide.facts.right)
    expect(wide.facts.top).toBeGreaterThan(wide.headline.bottom)
    expect(wide.scroll).toBeLessThanOrEqual(1280)
    const phone = await rects(390)
    expect(phone.options.left).toBeLessThan(phone.facts.right)
    expect(phone.facts.top).toBeGreaterThan(phone.headline.bottom)
    expect(phone.options.top).toBeGreaterThan(phone.facts.bottom)
    expect(phone.scroll).toBeLessThanOrEqual(390)
  }, 60_000)

  it('at 390px disables Merge while CI at the head is not green, and names why', async () => {
    const { page, close } = await openNeeds(390, decision({}, 'pending'))
    const buttons = await optionButtons(page)
    expect(buttons[0]).toEqual(['Merge', true, 'CI is pending at 6bb6a3f'])
    expect(((await page.locator('[data-facts]').textContent()) ?? '')).toContain('CI PENDING')
    expect(((await page.locator('[data-facts]').textContent()) ?? '')).toContain('6bb6a3f')
    expect(buttons[1]![1]).toBe(false)
    await close()
  }, 60_000)

  it('at 390px shows "No brief for <sha>" and the hub facts when the card has no current brief', async () => {
    const { brief: _brief, ...rest } = decision()
    const { page, close } = await openNeeds(390, { ...rest, noBrief: 'No brief for 6bb6a3f: Start review writes one' })
    expect(await page.locator('[data-part="why"]').count()).toBe(0)
    expect(await page.locator('[data-fold="evidence"]').count()).toBe(0)
    expect(await page.locator('[data-no-brief]').textContent()).toBe('No brief for 6bb6a3f: Start review writes one')
    await openFold(page, 'held-paths')
    expect(await page.locator('[data-fold="held-paths"] > div > div').count()).toBe(2)
    await close()
  }, 60_000)

  // The owner, 2026-11-18: one recommendation per card. docketship#183 (2026-12-13): it sits in the green box under the question, in the approved mockup's order.
  it('(#3574) marks Start review as the one pick, with Claude\'s reason under it, when the card has no brief', async () => {
    const { brief: _brief, ...rest } = decision()
    const { page, close } = await openNeeds(390, { ...rest, noBrief: 'No brief for 6bb6a3f: Start review writes one', pick: 'review', recommendation: 'Start review. CI is green at 6bb6a3f and the diff is 2 files +16 \u22123; a thread reads the held files and writes the brief.' })
    expect(await page.locator('[data-no-pick]').count()).toBe(0)
    expect(await page.locator('[data-v2-choice]:has([data-pick])').count()).toBe(1)
    expect(await page.locator('[data-v2-choice]:has([data-pick])').textContent()).toContain('Start review')
    // docketship#183: the reason sits once, in the green box under the question, and no longer under the pick.
    expect(await page.locator('[data-rec-box]').textContent()).toContain('CI is green at 6bb6a3f')
    expect(await page.locator('[data-v2-choice] [data-pick-reason]').count()).toBe(0)
    await close()
  }, 60_000)

  // docketship#183: the approved mockup's order at desktop and phone width: crumb, question, green box, Why it's yours, then the options with the pick first.
  it('(#183) orders crumb, question, recommendation box, Why it\u2019s yours and options top to bottom at 1280px and 390px', async () => {
    for (const width of [1280, 390]) {
      const { page, close } = await openNeeds(width, decision())
      const top = async (selector: string): Promise<number> => (await page.locator(selector).first().boundingBox())!.y
      const crumb = await top('[data-testid="v2-needs-crumb"]')
      const headline = await top('.v2-nd-headline')
      const rec = await top('[data-rec-box]')
      const why = await top('[data-region="why"]')
      const options = await top('[data-brief-options], [data-options]')
      expect([crumb < headline, headline < rec, rec < why].every(Boolean)).toBe(true)
      // On a phone the cards stack, so Why it's yours sits above the options; at desktop the options sit in the right column beside the left stack.
      if (width === 390) expect(why).toBeLessThan(options)
      else expect((await page.locator('[data-brief-options], [data-options]').first().boundingBox())!.x).toBeGreaterThan((await page.locator('[data-rec-box]').boundingBox())!.x)
      expect(await page.locator('[data-brief-options] [data-v2-choice], [data-options] [data-v2-choice]').first().locator('[data-pick]').count()).toBe(1)
      await close()
    }
  }, 60_000)

  it('(#183) the breadcrumb stays on one line at desktop width and wraps only at phone width', async () => {
    const white = async (width: number): Promise<{ space: string; lines: number }> => {
      const { page, close } = await openNeeds(width, decision())
      const out = await page.locator('[data-testid="v2-needs-crumb"]').evaluate((el) => ({ space: getComputedStyle(el).whiteSpace, lines: Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight || '16')) }))
      await close()
      return out
    }
    expect((await white(1280)).space).toBe('nowrap')
    expect((await white(1280)).lines).toBeLessThanOrEqual(1)
    expect((await white(390)).space).toBe('normal')
  }, 60_000)

  // docketship#3257: a thread that asks James to run something shows a Run step: the gate, one paste-ready block, what it changes, and an output box that sends the output back.
  describe('a Run step (#3257)', () => {
    const run = (open: boolean): NonNullable<Decision['run']> => ({
      step: { when: { kind: 'after-merge', pr: 3260, base: 'develop' }, where: { machine: 'Beta', repo: 'docketship/docketship', ref: 'develop', dir: 'infra/relay', awsProfile: 'example-org' }, command: 'pulumi up --stack prod', changes: 'the relay worker route' },
      gate: open ? { open: true, label: 'Runs after #3260 merged into develop; develop holds it now' } : { open: false, label: 'Waits on #3260 merging into develop', waitsOn: 3260 },
      block: "( set -uo pipefail\n  pulumi up --stack prod 2>&1 | tee out.log )",
    })
    const withRun = (open: boolean): Decision => ({ question: 'Run the relay deploy on Beta?', why: 'It changes production.', options: [], run: run(open) })

    it('at 390px shows the gate, the block with Copy disabled while the gate is closed, the changes line, and an I-ran-it box', async () => {
      const { page, close } = await openNeeds(390, withRun(false), ['answer-with-text'])
      expect(((await page.locator('[data-run-gate]').textContent()) ?? '').trim()).toBe('Waits on #3260 merging into develop')
      expect(await page.locator('[data-run-gate]').getAttribute('data-open')).toBe('false')
      expect((await page.locator('[data-run-block]').textContent()) ?? '').toContain('pulumi up --stack prod')
      expect(await page.locator('[data-run] button', { hasText: 'Copy' }).isDisabled()).toBe(true)
      expect(((await page.locator('[data-run-changes]').textContent()) ?? '').trim()).toBe('Changes: the relay worker route')
      expect(((await page.locator('[data-run-where]').textContent()) ?? '')).toContain('Beta')
      expect(await page.locator('[data-run] textarea').count()).toBe(1)
      expect(await page.locator('[data-run-ran]').isDisabled()).toBe(true)
      expect(await noSidewaysScroll(page)).toBe(true)
      await close()
    }, 60_000)

    it('at 390px enables Copy once the gate is open, and Send output sends the output through the row text action, prefixed with the command and the ref', async () => {
      const presses: Array<{ path: string; body: string }> = []
      const { page, close } = await openNeeds(390, withRun(true), ['answer-with-text'], presses)
      expect(await page.locator('[data-run] button', { hasText: 'Copy' }).isDisabled()).toBe(false)
      expect(await page.locator('[data-run-ran]').isDisabled()).toBe(true)
      await page.locator('[data-run] textarea').fill('Resources: 3 updated')
      expect(await page.locator('[data-run-ran]').isDisabled()).toBe(false)
      await page.locator('[data-run-ran]').click()
      await expect.poll(() => presses.length).toBe(1)
      expect(presses[0]!.path).toBe('/api/rows/pr%3Aacme%2Fblobs%23898:answer-with-text')
      const text = (JSON.parse(presses[0]!.body) as { text: string }).text
      expect(text.startsWith('Ran `pulumi up --stack prod` at develop on Beta:')).toBe(true)
      expect(text).toContain('Resources: 3 updated')
      await close()
    }, 60_000)
  })

  // docketship#272: the options are one radio group and one confirm button. docketship#278: each radio card is at least 44px high; the confirm pill is the 30px every other .v2-pill is, and reaches 44px through .v2-hit.
  it('at 390px renders each radio card at least 44px high and the confirm pill at the height of the free-text pill', async () => {
    const presses: Array<{ path: string; body: string }> = []
    const { brief: _brief, ...plain } = decision()
    const { page, close } = await openNeeds(390, plain, ['answer-with-text'], presses)
    const radios = await page.locator('[data-options] [role="radio"]').evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)))
    expect(radios.length).toBe(3)
    for (const height of radios) expect(height).toBeGreaterThanOrEqual(44)
    const confirm = page.locator('.v2-nd-confirm > button.v2-pill')
    await page.locator('[data-options] [role="radio"]').first().click()
    const written = page.locator('textarea.v2-nd-text').locator('xpath=..').locator('button.v2-pill')
    const confirmBox = (await confirm.boundingBox())!
    const writtenBox = (await written.boundingBox())!
    expect(Math.abs(confirmBox.height - writtenBox.height)).toBeLessThanOrEqual(1)
    expect(Math.abs(confirmBox.height - 30)).toBeLessThanOrEqual(1)
    for (const button of [confirm, written]) {
      expect(await button.evaluate((el) => el.classList.contains('v2-hit'))).toBe(true)
      expect(await button.evaluate((el) => Number.parseFloat(getComputedStyle(el, '::after').height))).toBeGreaterThanOrEqual(44)
    }
    // A mouse click 5px below the 30px pill lands on its 44px hit target and sends the confirm.
    await confirm.scrollIntoViewIfNeeded()
    const inView = (await confirm.boundingBox())!
    await page.mouse.click(inView.x + inView.width / 2, inView.y + inView.height + 5)
    await expect.poll(() => presses.length).toBe(1)
    expect(presses[0]!.path).toBe('/api/rows/pr%3Aacme%2Fblobs%23898:merge')
    await close()
  }, 60_000)

  // docketship#278: Panel draws the card's one rounded border, so focusing the card for keyboard navigation draws no second outline inside it.
  it('draws no focus outline on the decision card when it takes focus', async () => {
    const { page, close } = await openNeeds(1280, decision())
    const outline = await page.evaluate(() => {
      const card = document.querySelector<HTMLElement>('[data-testid="v2-needs-card"]')!
      card.focus()
      return { focused: document.activeElement === card, style: getComputedStyle(card).outlineStyle }
    })
    expect(outline).toEqual({ focused: true, style: 'none' })
    await close()
  }, 60_000)

  // docketship#278: a single-line radio card is the same 44px high selected or not, and its dot and label sit on the card's vertical center.
  it('keeps single-line radio cards one height before and after a selection and centers their dot and label', async () => {
    const { brief: _brief, ...plain } = decision({ options: [{ op: 'merge', label: 'Merge', outcome: '' }, { op: 'review', label: 'Start review', outcome: '' }, { op: 'close-pr', label: 'Close PR', outcome: '' }] })
    const { page, close } = await openNeeds(390, plain)
    const measure = () => page.locator('[data-options] [role="radio"]').evaluateAll((els) => els.map((el) => {
      const box = el.getBoundingClientRect()
      const middle = (sel: string): number => { const r = el.querySelector(sel)!.getBoundingClientRect(); return r.top + r.height / 2 - box.top - box.height / 2 }
      return { height: Math.round(box.height * 10) / 10, dot: Math.round(middle('.v2-nd-radio-dot') * 10) / 10, label: Math.round(middle('.v2-nd-opt-label') * 10) / 10, body: el.querySelector('.v2-nd-opt-body') !== null }
    }))
    const before = await measure()
    await page.locator('[data-options] [role="radio"]').nth(1).click()
    const after = await measure()
    expect(before.map((m) => m.height)).toEqual(after.map((m) => m.height))
    expect(new Set(after.map((m) => m.height)).size).toBe(1)
    for (const m of after) {
      expect(m.body).toBe(false)
      expect(Math.abs(m.dot)).toBeLessThanOrEqual(1)
      expect(Math.abs(m.label)).toBeLessThanOrEqual(1)
    }
    await close()
  }, 60_000)
})
