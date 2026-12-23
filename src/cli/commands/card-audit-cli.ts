// reqts/needs-card-visual-audit.md. Wired as `docketship card-audit snapshot [--hub <url>] [--out <dir>]` and `docketship card-audit grade <run-dir> [--vision]`.
// `snapshot` opens the hub's Needs page at 390 px and 1280 px, steps through every card with the page's own Next card button, and writes each card's screenshots, DOM record, row and plain text.
// `grade` runs the rubric over a run directory, optionally sends each 390 px screenshot to Claude once, and writes report.json and report.html. Neither command presses an action button or sends anything.
import type Anthropic from '@anthropic-ai/sdk'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { BrowserContext, Page } from 'playwright-core'
import { readCardElements, readCardInk } from '../../adapters/card-dom-reader.js'
import { createCardReasonCall } from '../../adapters/card-reason-model.js'
import { DEFAULT_STATE_DIR } from '../../config/config.js'
import { hubTargetOf, withEnvFile, type HubTargetSource } from '../../config/env-file.js'
import { buildReport, parseVisionReply, reportHtml, SnapshotDomSchema, totalsLines, VISION_PROMPT, VisionReplySchema, type AuditRow, type CardInput, type SnapshotDom, type VisionOutcome } from '../../core/card-audit.js'
import { pageHtml } from '../../page/html.js'
import { renderNeedsCardText, type CardTextRow } from '../../core/card-plain-text.js'
import { parseCommandArgs } from '../args.js'
import { needsYouRows } from './brief-backfill-cli.js'
import { ports } from '../../ports/index.js'
import { errorMessage } from '../../util/errors.js'

const SNAPSHOT_USAGE = 'usage: docketship card-audit snapshot [--hub <url>] [--out <dir>] [--bundle <dir>] [--config <path>]\n'
const GRADE_USAGE = 'usage: docketship card-audit grade <run-dir> [--vision] [--config <path>]\n'
const USAGE = `${SNAPSHOT_USAGE}${GRADE_USAGE}`
const WIDTHS = [390, 1280] as const
const CARD = '[data-testid="v2-needs-card"]'
const MAX_CARDS = 2000
const JSON_ONLY = 'Your last reply was not valid JSON. Reply with only the JSON object: no prose before or after it, no code fence.'
const VISION_MODEL = 'claude-sonnet-5-5'

export interface VisionInput {
  png: Buffer
  cardText: string
  row: unknown
  /** True on the second ask, after a reply that did not parse: the request says the reply must be only JSON. */
  jsonOnly?: boolean
}

export interface CardAuditIo extends HubTargetSource {
  out(text: string): void
  err(text: string): void
  /** Default: the global `fetch`. */
  fetch?: typeof fetch
  /** Default: the ports' clock. */
  now?(): number
  /** Where runs go when `--out` is absent. Default `<state dir>/card-audit`. */
  outDir?: string
  /** Called on each new browser context before the page loads; a test stubs the hub's routes here. */
  prepareContext?(context: BrowserContext): Promise<void>
  /** The model's raw text reply for one card. Default: Claude through the Messages API, keyed by `ANTHROPIC_API_KEY` from the environment or the env file. */
  vision?(input: VisionInput): Promise<string>
}

const slugOf = (key: string): string => key.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'card'

interface Captured {
  key: string
  bucket: string
  png: Buffer
  dom: SnapshotDom
}

const readMeta = (): { key: string; bucket: string; place: string } => {
  const card = document.querySelector('[data-testid="v2-needs-card"]')
  const tab = document.querySelector('button.v2-nd-tab[aria-pressed="true"]')
  return { key: card?.getAttribute('data-row-key') ?? '', bucket: (tab?.textContent ?? '').replace(/\s*\d+\s*$/, '').trim().toLowerCase(), place: document.querySelector('.v2-nd-pager span')?.textContent ?? '' }
}

/** Every card the page shows at one width, in the page's own order, reached with its Next card button. */
async function walk(page: Page, base: string, width: number, warn: (text: string) => void): Promise<{ cards: Captured[]; signIn: boolean }> {
  let refused = false
  page.on('response', (res) => {
    if (res.url().startsWith(`${base}/api/`) && (res.status() === 401 || res.status() === 403)) refused = true
  })
  await page.goto(`${base}/needs`, { waitUntil: 'domcontentloaded' })
  try {
    await page.waitForSelector(CARD, { timeout: 30_000 })
  } catch {
    const form = (await page.locator('input[type="password"], form[action="/login"]').count()) > 0
    return { cards: [], signIn: form || refused }
  }
  // The build badge (html.ts) is fixed to the viewport, so a full-card screenshot draws it over whatever text sits at that scroll position.
  await page.addStyleTag({ content: `body > div[style*='position:fixed'] { display: none !important; }` })
  const out: Captured[] = []
  for (let i = 0; i < MAX_CARDS; i += 1) {
    const meta = await page.evaluate(readMeta)
    const elements = (await page.evaluate(readCardElements)) as SnapshotDom['elements']
    const ink = await page.evaluate(readCardInk)
    const png = await page.locator(CARD).screenshot()
    out.push({ key: meta.key, bucket: meta.bucket, png, dom: { viewport: { w: width }, rowKey: meta.key, bucket: meta.bucket, elements, ink } })
    const next = page.locator('button[aria-label="Next card"]')
    if (await next.isDisabled()) break
    await next.click()
    // Two cards can share a row key (a lesson card and its story), so the pager's position is part of what changes.
    try {
      await page.waitForFunction(([selector, previous]) => `${document.querySelector(selector as string)?.getAttribute('data-row-key') ?? ''}|${document.querySelector('.v2-nd-pager span')?.textContent ?? ''}` !== previous, [CARD, `${meta.key}|${meta.place}`] as const, { timeout: 15_000 })
    } catch {
      warn(`Next card did nothing at ${width}px after ${meta.key} (${meta.place}); the cards after it are not in the snapshot`)
      break
    }
  }
  return { cards: out, signIn: false }
}

/** The hub's build id from `GET /api/build`, for the shell's version stamp; undefined when the hub does not answer it. */
async function hubBuildId(base: string, token: string, fetcher: typeof fetch): Promise<string | undefined> {
  try {
    const res = await fetcher(`${base}/api/build`, token === '' ? {} : { headers: { authorization: `Bearer ${token}` } })
    const body = res.ok ? ((await res.json()) as { build?: unknown }) : null
    return typeof body?.build === 'string' ? body.build : undefined
  } catch {
    return undefined
  }
}

/** The page assets `--bundle` replaces, by request path. A file the directory lacks (`dist/page` holds no layout.css) is read from the hub. */
const BUNDLE_FILES: Record<string, { file: string; type: string } | undefined> = {
  '/page.js': { file: 'page.js', type: 'text/javascript; charset=utf-8' },
  '/page.css': { file: 'page.css', type: 'text/css; charset=utf-8' },
  '/layout.css': { file: 'layout.css', type: 'text/css; charset=utf-8' },
}

const runIdOf = (nowMs: number): string => new Date(nowMs).toISOString().replace(/\.\d+Z$/, 'Z').replace(/[:.]/g, '-')

const writeJson = (path: string, value: unknown): void => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)

/** Exit 0 when the snapshot is written, 1 when the hub or the browser fails, 2 on usage. */
export async function runCardAuditSnapshot(argv: string[], io: CardAuditIo): Promise<number> {
  const parsed = parseCommandArgs(argv, { options: { hub: { type: 'string' }, out: { type: 'string' }, bundle: { type: 'string' } } }, io, SNAPSHOT_USAGE)
  if (parsed === undefined) return 2
  const envFile = io.envFile ?? join(dirname(parsed.configPath), 'env')
  const found = hubTargetOf({ ...io, envFile }, () => ports().env.all())
  const url = parsed.values.hub ?? found?.url
  if (url === undefined) {
    io.err('no hub to snapshot: pass --hub <url>, or set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN in the environment or the env file beside the bridge config\n')
    return 1
  }
  const base = url.replace(/\/+$/, '')
  const token = found?.token ?? ''
  let rows: AuditRow[]
  try {
    rows = await needsYouRows<AuditRow>(base, token, io.fetch ?? ports().env.fetch)
  } catch (error) {
    io.err(`the docketship hub is not readable at ${base}: ${errorMessage(error)}\n`)
    return 1
  }
  const rowOf = new Map(rows.flatMap((r) => (r.key === undefined ? [] : [[r.key, r] as const])))
  const root = resolve(parsed.values.out ?? io.outDir ?? join(DEFAULT_STATE_DIR, 'card-audit'))
  const runDir = join(root, runIdOf(io.now?.() ?? ports().clock.now()))
  const bundleDir = parsed.values.bundle === undefined ? undefined : resolve(parsed.values.bundle)
  const buildId = await hubBuildId(base, token, io.fetch ?? ports().env.fetch)
  const walked = new Map<number, Captured[]>()
  let browser: Awaited<ReturnType<(typeof import('playwright-core'))['chromium']['launch']>> | undefined
  try {
    browser = await (await import('playwright-core')).chromium.launch()
    for (const width of WIDTHS) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width < 600 })
      try {
        // The hub serves its page shell to a session cookie only, so the shell is built here, as the hub builds it for a same-origin visit. Every other request carries the bearer.
        const origin = new URL(base).origin
        await context.route(`${origin}/**`, (route) => {
          const request = route.request()
          const local = bundleDir === undefined ? undefined : BUNDLE_FILES[new URL(request.url()).pathname]
          if (bundleDir !== undefined && local !== undefined && existsSync(join(bundleDir, local.file))) {
            return route.fulfill({ status: 200, contentType: local.type, body: readFileSync(join(bundleDir, local.file)) })
          }
          if (request.resourceType() === 'document' && request.method() === 'GET') {
            return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: pageHtml(null, null, buildId, undefined, null, false, 'same-origin', null, origin) })
          }
          return route.continue(token === '' ? {} : { headers: { ...request.headers(), authorization: `Bearer ${token}` } })
        })
        await io.prepareContext?.(context)
        const result = await walk(await context.newPage(), base, width, (text) => io.err(`warning: ${text}\n`))
        if (result.signIn) {
          io.err('warning: the Needs page showed its sign-in form; no cards captured\n')
          return 1
        }
        walked.set(width, result.cards)
      } finally {
        await context.close()
      }
    }
  } catch (error) {
    io.err(`the Needs page could not be read at ${base}: ${errorMessage(error)}\n`)
    return 1
  } finally {
    await browser?.close()
  }
  mkdirSync(runDir, { recursive: true })
  writeJson(join(runDir, 'run.json'), { bundle: bundleDir === undefined ? 'live' : `local:${bundleDir}` })
  const counts = new Map<string, number>()
  const used = new Map<string, number>()
  for (const [index, card] of (walked.get(390) ?? []).entries()) {
    const base = slugOf(card.key)
    const again = used.get(base) ?? 0
    used.set(base, again + 1)
    const dir = join(runDir, 'cards', again === 0 ? base : `${base}-${again + 1}`)
    mkdirSync(dir, { recursive: true })
    const row = rowOf.get(card.key) ?? null
    writeJson(join(dir, 'row.json'), row)
    writeFileSync(join(dir, 'card.txt'), row === null ? '' : renderCardText(row))
    for (const width of WIDTHS) {
      const there = walked.get(width) ?? []
      // The page orders cards the same at both widths; a width that shows another count is matched by key.
      const mine = there.length === (walked.get(390) ?? []).length ? there[index] : there.find((c) => c.key === card.key)
      if (mine === undefined) continue
      writeFileSync(join(dir, `${width}.png`), mine.png)
      writeJson(join(dir, `dom-${width}.json`), mine.dom)
    }
    counts.set(card.bucket, (counts.get(card.bucket) ?? 0) + 1)
  }
  if (counts.size === 0) mkdirSync(runDir, { recursive: true })
  for (const [bucket, n] of counts) io.out(`${bucket}: ${n}\n`)
  io.out(`${[...counts.values()].reduce((a, b) => a + b, 0)} cards\nrun directory: ${runDir}\n`)
  return 0
}

function renderCardText(row: AuditRow): string {
  try {
    return renderNeedsCardText(row as unknown as CardTextRow)
  } catch (error) {
    return `card text could not be rendered: ${errorMessage(error)}\n`
  }
}

const readJson = (path: string): unknown => (existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as unknown) : null)

/** The default vision call: one Messages API request with the screenshot and the card text; the reply's text blocks joined. */
function claudeVision(apiKeyOf: () => string | undefined): (input: VisionInput) => Promise<string> {
  const call = createCardReasonCall<Anthropic.MessageCreateParamsNonStreaming>(apiKeyOf)
  return async ({ png, cardText, row, jsonOnly }) => {
    const reply = (await call({
      model: VISION_MODEL,
      max_tokens: 1024,
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } },
        { type: 'text', text: `${jsonOnly === true ? `${JSON_ONLY}\n\n` : ''}${VISION_PROMPT}\n\nRow kind: ${(row as { kind?: string } | null)?.kind ?? 'unknown'}\n\nPlain-text card:\n${cardText}` },
      ] }],
    })) as { content?: Array<{ type: string; text?: string }> }
    return (reply.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('')
  }
}

/** Exit 0 when the report is written, 1 when the run directory cannot be read, 2 on usage. */
export async function runCardAuditGrade(argv: string[], io: CardAuditIo): Promise<number> {
  const parsed = parseCommandArgs(argv, { options: { vision: { type: 'boolean' } }, allowPositionals: true }, io, GRADE_USAGE)
  if (parsed === undefined || parsed.positionals.length !== 1) {
    if (parsed !== undefined) io.err(GRADE_USAGE)
    return 2
  }
  const runDir = resolve(parsed.positionals[0]!)
  const cardsDir = join(runDir, 'cards')
  if (!existsSync(cardsDir)) {
    io.err(`no cards directory in ${runDir}\n`)
    return 1
  }
  const envFile = io.envFile ?? join(dirname(parsed.configPath), 'env')
  const askVision = parsed.values.vision === true ? io.vision ?? claudeVision(() => withEnvFile(io.env ?? ports().env.all(), envFile)['ANTHROPIC_API_KEY']) : undefined
  const cacheDir = join(dirname(runDir), 'vision-cache')
  const inputs: CardInput[] = []
  for (const slug of readdirSync(cardsDir).sort()) {
    const dir = join(cardsDir, slug)
    const doms = WIDTHS.flatMap((w) => {
      const raw = readJson(join(dir, `dom-${w}.json`))
      const dom = raw === null ? null : SnapshotDomSchema.safeParse(raw)
      return dom?.success === true ? [dom.data] : []
    })
    const rowRaw = readJson(join(dir, 'row.json'))
    const row = rowRaw === null ? null : (rowRaw as AuditRow)
    const pngPath = join(dir, '390.png')
    const png = existsSync(pngPath) ? readFileSync(pngPath) : null
    const input: CardInput = { slug, screenshot: `cards/${slug}/390.png`, screenshotBase64: png?.toString('base64') ?? null, doms, row }
    if (askVision !== undefined) {
      input.vision = png === null ? { ok: false, reason: 'no 390 px screenshot' } : await visionFor(askVision, cacheDir, png, existsSync(join(dir, 'row.json')) ? readFileSync(join(dir, 'row.json')) : Buffer.alloc(0), existsSync(join(dir, 'card.txt')) ? readFileSync(join(dir, 'card.txt'), 'utf8') : '', rowRaw)
    }
    inputs.push(input)
  }
  const bundle = (readJson(join(runDir, 'run.json')) as { bundle?: string } | null)?.bundle
  const report = buildReport(basename(runDir), inputs, bundle)
  writeJson(join(runDir, 'report.json'), { runId: report.runId, ...(report.bundle === undefined ? {} : { bundle: report.bundle }), totals: report.totals, cards: report.cards.map(({ screenshotBase64: _drop, ...card }) => card) })
  writeFileSync(join(runDir, 'report.html'), reportHtml(report))
  for (const line of totalsLines(report)) io.out(`${line}\n`)
  io.out(`report: ${join(runDir, 'report.html')}\n`)
  return 0
}

/** One card's vision outcome: the cache when the screenshot and row are unchanged, else one model call. A failed or malformed reply is not cached. */
async function visionFor(ask: (input: VisionInput) => Promise<string>, cacheDir: string, png: Buffer, rowBytes: Buffer, cardText: string, row: unknown): Promise<VisionOutcome> {
  const hash = createHash('sha256').update(png).update(rowBytes).digest('hex')
  const cached = join(cacheDir, `${hash}.json`)
  const hit = VisionReplySchema.safeParse(readJson(cached))
  if (hit.success) return { ok: true, reply: hit.data }
  let outcome: VisionOutcome
  try {
    outcome = parseVisionReply(await ask({ png, cardText, row }))
    if (!outcome.ok) outcome = parseVisionReply(await ask({ png, cardText, row, jsonOnly: true }))
  } catch (error) {
    return { ok: false, reason: errorMessage(error) }
  }
  if (outcome.ok) {
    mkdirSync(cacheDir, { recursive: true })
    writeJson(cached, outcome.reply)
  }
  return outcome
}

export async function cardAuditMain(argv: string[]): Promise<number> {
  const io: CardAuditIo = { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) }
  if (argv[0] === 'snapshot') return runCardAuditSnapshot(argv.slice(1), io)
  if (argv[0] === 'grade') return runCardAuditGrade(argv.slice(1), io)
  io.err(USAGE)
  return 2
}
