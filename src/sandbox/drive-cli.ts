// docketship#947: `docketship drive snapshot|click|screenshot` opens the sandbox hub's picker page in headless Chromium through Playwright's library
// API, one browser per command. It acts on the sandbox `sandbox up` made (`--dir`, DOCKETSHIP_SANDBOX_DIR or the pointer file) and on no other URL.
import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { BrowserContext, Page } from 'playwright-core'
import { readAfterPress } from './drive-settle.js'
import { findAction, findRow, readAsks, readPage, type DriveAsk, type DriveSnapshot } from './drive-snapshot.js'
import { readState, resolveStateDir } from './state.js'

import { errorMessage } from '../util/errors.js'
export interface DriveIo {
  out(line: string): void
  err(line: string): void
  env: NodeJS.ProcessEnv
}

const USAGE = 'usage: docketship drive snapshot | click <row> <action> | screenshot <path>   [--dir <sandbox stateDir>]'
const PAGE_WAIT_MS = 15_000
/** After the rows render, the page gets this long to apply the health and banner state its first frames carry. */
const SETTLE_MS = 400
/** docketship#2998: how long `snapshot` waits on the home for an ask card; a hub with no ask holds none, so the wait ends empty. */
const ASK_WAIT_MS = 3_000

/** The arguments that are not the `--dir <path>` pair. */
export const positional = (args: readonly string[]): string[] => args.filter((a, i) => a !== '--dir' && args[i - 1] !== '--dir')

/**
 * docketship#2801: signs `context` in to the hub at `url`, so its pages load on the session cookie the hub sets.
 * #3371: `POST /login` takes no `token` field. #3420: `sandbox up` sets a password and records it in `sandbox.json`, so a caller that holds it as `storedPassword` posts that to the login and changes nothing.
 * Without one (a sandbox an older build started, or a checkout's own `sandbox up --json` that printed none), the bearer `token` sets a throwaway password (`POST /account/password`) and the login posts it.
 * The hub here is always the sandbox's own, so no real owner's password is replaced.
 */
export async function signIn(context: BrowserContext, url: string, token: string, storedPassword?: string): Promise<void> {
  const password = storedPassword ?? randomBytes(24).toString('hex')
  if (storedPassword === undefined) {
    const set = await context.request.post(new URL('/account/password', url).href, { headers: { authorization: `Bearer ${token}` }, data: { password } })
    if (set.status() !== 204) throw new Error(`the hub refused its sign-in token (${set.status()})`)
  }
  const login = await context.request.post(new URL('/login', url).href, { form: { password }, maxRedirects: 0 })
  if (login.status() !== 303) throw new Error(`the hub refused the sandbox sign-in (${login.status()})`)
}

/**
 * One headless Chromium on `url`, after its rows render. Reading the page (`page.evaluate(readPage)`) is read-only; `drive click` is the only caller that presses anything.
 * docketship#2801: a hub serves its page to a browser that holds a session cookie, so with a `token` the context signs in first (`POST /login`) and the page loads on that cookie.
 */
export async function open(url: string, token?: string, storedPassword?: string): Promise<{ page: Page; close(): Promise<void> }> {
  const { chromium } = await import('playwright-core')
  const browser = await chromium.launch({ headless: true })
  try {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
    if (token !== undefined) await signIn(context, url, token, storedPassword)
    const page = await context.newPage()
    // docketship#2957: `/` is the section-card home; the rows `drive` reads live at `/rows`.
    await page.goto(new URL('/rows', url).href, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="v2-row"]', { timeout: PAGE_WAIT_MS })
    await page.waitForTimeout(SETTLE_MS)
    return { page, close: () => browser.close() }
  } catch (error) {
    await browser.close().catch(() => undefined)
    throw error
  }
}

/** docketship#2879: loads the hub page again on the same session and waits for its rows, as `open` does. */
async function reload(page: Page): Promise<void> {
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-testid="v2-row"]', { timeout: PAGE_WAIT_MS })
  await page.waitForTimeout(SETTLE_MS)
}

/** docketship#2998: the ask cards of the home. The page keeps them on `/`, not on `/rows`, so this loads `/` on the same session and waits for a card before it reads. */
async function readHomeAsks(page: Page, url: string): Promise<DriveAsk[]> {
  await page.goto(new URL('/', url).href, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-ask-thread]', { timeout: ASK_WAIT_MS }).catch(() => undefined)
  return page.evaluate(readAsks)
}

export async function driveMain(args: string[], io: DriveIo): Promise<number> {
  const [command, ...rest] = args
  if (command !== 'snapshot' && command !== 'click' && command !== 'screenshot') {
    io.err(USAGE)
    return 1
  }
  const stateDir = resolveStateDir(rest, io.env)
  const state = stateDir === null ? null : readState(stateDir)
  if (state === null) {
    io.err('no sandbox is up: run `docketship sandbox up`, or pass --dir <stateDir>')
    return 1
  }
  const operands = positional(rest)
  if ((command === 'click' && operands.length !== 2) || (command === 'screenshot' && operands.length !== 1) || (command === 'snapshot' && operands.length !== 0)) {
    io.err(USAGE)
    return 1
  }
  let session: Awaited<ReturnType<typeof open>>
  try {
    session = await open(state.hub.url, state.hub.token, state.hub.password)
  } catch (error) {
    io.err(`drive could not open ${state.hub.url}: ${errorMessage(error)}`)
    if (error instanceof Error && /Executable doesn't exist/.test(error.message)) io.err('Chromium is missing: run `pnpm exec playwright-core install chromium`')
    return 1
  }
  try {
    if (command === 'snapshot') {
      const snapshot: DriveSnapshot = await session.page.evaluate(readPage)
      io.out(JSON.stringify({ ...snapshot, asks: await readHomeAsks(session.page, state.hub.url) }, null, 2))
      return 0
    }
    if (command === 'screenshot') {
      const path = resolve(operands[0] ?? '')
      mkdirSync(dirname(path), { recursive: true })
      await session.page.screenshot({ path, fullPage: true })
      io.out(path)
      return 0
    }
    const [rowRef = '', actionName = ''] = operands
    const before: DriveSnapshot = await session.page.evaluate(readPage)
    const row = findRow(before.rows, rowRef)
    if (row === null) {
      io.err(`no single row matches ${JSON.stringify(rowRef)}; rows: ${before.rows.map((r) => r.key).join(', ')}`)
      return 1
    }
    const action = findAction(row, actionName)
    if (action === null) {
      io.err(`row ${row.key} has no action ${JSON.stringify(actionName)}; actions: ${row.actions.map((a) => a.op).join(', ')}`)
      return 1
    }
    if (action.disabled) {
      io.err(`action ${action.op} on ${row.key} is disabled`)
      return 1
    }
    // A ⋯ menu action has no button in the row until the menu opens.
    const rowLocator = session.page.locator(`[data-testid="v2-row"][data-key="${row.key}"]`)
    const shown = rowLocator.locator(`[data-cell="actions"] [data-op="${action.op}"]`)
    if ((await shown.count()) > 0) await shown.first().click()
    else {
      await rowLocator.getByRole('button', { name: 'More actions' }).click()
      await rowLocator.locator(`[role="menu"] [data-op="${action.op}"]`).first().click()
    }
    // docketship#2879: the hub answers a press after a round trip that grows under load, so the page is read until the row changes, and reloaded when the hub pushes nothing.
    const { page } = session
    const after = await readAfterPress({ read: () => page.evaluate(readPage), sleep: (ms) => page.waitForTimeout(ms), refresh: () => reload(page), before, rowKey: row.key })
    io.out(JSON.stringify({ clicked: { row: row.key, action: action.op }, after }, null, 2))
    return 0
  } finally {
    await session.close()
  }
}
