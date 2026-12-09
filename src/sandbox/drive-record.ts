// docketship#1092: `docketship drive record start|stop` records a video of the picker page across commands. `record start` spawns a
// detached `drive run-recorder` child (the way `sandbox up` spawns its hub and fake T3) that holds one headless Chromium with
// Playwright's `recordVideo` on the sandbox's page; its pid goes into the sandbox's `sandbox.json`, so `record stop` and
// `sandbox down` find it again. `record stop <path>` writes a `recorder.stop` request the child answers by closing its context —
// which flushes the WebM — renaming the video to `<path>` and exiting.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { BrowserContext, Page } from 'playwright-core'
import { ports } from '../ports/index.js'
import { positional, signIn } from './drive-cli.js'
import { readyFile } from './sandbox-cli.js'
import { isSandboxProcess, readState, resolveStateDir, writeState, type SandboxState } from './state.js'
import { writeJson } from '../state/json-file.js'

import { errorMessage } from '../util/errors.js'
export interface RecordIo {
  out(line: string): void
  err(line: string): void
  /** The path of the `cli.js` the recorder child runs. */
  cliPath: string
  env: NodeJS.ProcessEnv
  /** Overridable in tests: spawns the recorder child for `stateDir` and returns its pid. */
  spawnRecorder?(stateDir: string): number
}

const RECORD_USAGE = 'usage: docketship drive record start | record stop <path>.webm   [--dir <sandbox stateDir>]'
const STOP_WAIT_MS = 15_000
/** After the rows render, the page gets this long to apply the health and banner state its first frames carry. */
const PAGE_WAIT_MS = 15_000
const VIEWPORT = { width: 1400, height: 900 }

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** The newest WebM Playwright wrote into the recording directory, or null when none is there. */
function latestVideo(dir: string): string | null {
  try {
    const files = readdirSync(dir)
      .filter((name) => name.endsWith('.webm'))
      .map((name) => ({ name, at: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at)
    return files[0] === undefined ? null : join(dir, files[0].name)
  } catch {
    return null
  }
}

/** The path a `recorder.stop` request names, or null while there is none. */
function readStopRequest(stateDir: string): string | null {
  try {
    return (JSON.parse(readFileSync(join(stateDir, 'recorder.stop'), 'utf8')) as { path: string }).path
  } catch {
    return null
  }
}

function defaultSpawnRecorder(io: RecordIo, stateDir: string): number {
  // The recorder holds the browser, and every `drive` command's browser runs in the user's real environment — Playwright
  // finds its Chromium under the real HOME. It reads no picker or T3 config and runs no `gh`, so the sandbox child env's
  // HOME and PATH tightening would only hide the browsers.
  return ports().env.spawnDetached(process.execPath, [io.cliPath, 'drive', 'run-recorder', '--dir', stateDir], { env: io.env, logPath: join(stateDir, 'recorder.log') })
}

async function recordStart(stateDir: string, state: SandboxState, io: RecordIo): Promise<number> {
  if (state.recorder !== undefined && isSandboxProcess(state.recorder.pid, stateDir)) {
    io.err(`a recorder is already running (pid ${state.recorder.pid}); stop it with \`docketship drive record stop <path>.webm\``)
    return 1
  }
  // A stale recording from a dead recorder must not end up in the new video's directory.
  rmSync(join(stateDir, 'recorder.ready'), { force: true })
  rmSync(join(stateDir, 'recorder.stop'), { force: true })
  rmSync(join(stateDir, 'record'), { recursive: true, force: true })
  const pid = (io.spawnRecorder ?? ((dir: string) => defaultSpawnRecorder(io, dir)))(stateDir)
  try {
    await readyFile(stateDir, 'recorder.ready', pid, 'recorder.log')
  } catch (error) {
    io.err(errorMessage(error))
    return 1
  }
  writeState({ ...state, recorder: { pid } })
  io.out(`recorder started (pid ${pid}); stop it with \`docketship drive record stop <path>.webm\``)
  return 0
}

async function recordStop(stateDir: string, state: SandboxState, operands: readonly string[], io: RecordIo): Promise<number> {
  const asked = operands[0] === undefined ? undefined : resolve(operands[0])
  if (asked === undefined) {
    io.err(RECORD_USAGE)
    return 1
  }
  const pid = state.recorder?.pid ?? null
  if (pid === null || !isSandboxProcess(pid, stateDir)) {
    if (state.recorder !== undefined) writeState({ ...state, recorder: undefined })
    io.err('no recorder is running: run `docketship drive record start`')
    return 1
  }
  writeJson(join(stateDir, 'recorder.stop'), { path: asked })
  const stop = ports().clock.now() + STOP_WAIT_MS
  while (ports().clock.now() < stop && isSandboxProcess(pid, stateDir)) await sleep(100)
  if (isSandboxProcess(pid, stateDir)) {
    process.kill(pid, 'SIGTERM')
    io.err(`the recorder (pid ${pid}) did not answer its stop request within ${STOP_WAIT_MS} ms; sent SIGTERM`)
    return 1
  }
  if (!existsSync(asked)) {
    io.err(`the recorder stopped but wrote no video at ${asked}; ${join(stateDir, 'recorder.log')} holds its output`)
    return 1
  }
  rmSync(join(stateDir, 'recorder.ready'), { force: true })
  rmSync(join(stateDir, 'recorder.stop'), { force: true })
  writeState({ ...state, recorder: undefined })
  io.out(asked)
  return 0
}

export async function recordMain(args: string[], io: RecordIo): Promise<number> {
  const [subcommand, ...rest] = args
  if (subcommand !== 'start' && subcommand !== 'stop') {
    io.err(RECORD_USAGE)
    return 1
  }
  const stateDir = resolveStateDir(rest, io.env)
  const state = stateDir === null ? null : readState(stateDir)
  if (stateDir === null || state === null) {
    io.err('no sandbox is up: run `docketship sandbox up`, or pass --dir <stateDir>')
    return 1
  }
  if (subcommand === 'start') return recordStart(stateDir, state, io)
  return recordStop(stateDir, state, positional(rest), io)
}

/** `docketship drive run-recorder --dir <stateDir>`: the child process `drive record start` spawns; it stays alive on its browser. */
export async function runRecorderMain(args: string[]): Promise<void> {
  const at = args.indexOf('--dir')
  const stateDir = at === -1 ? undefined : args[at + 1]
  if (stateDir === undefined) throw new Error('usage: drive run-recorder --dir <stateDir>')
  const state = readState(stateDir)
  if (state === null) throw new Error(`run-recorder: no sandbox state in ${stateDir}`)
  const { chromium } = await import('playwright-core')
  const recordDir = join(stateDir, 'record')
  rmSync(recordDir, { recursive: true, force: true })
  const browser = await chromium.launch({ headless: true })
  const held: { page: Page; context: BrowserContext } = await (async () => {
    const context = await browser.newContext({ viewport: VIEWPORT, recordVideo: { dir: recordDir, size: VIEWPORT } })
    await signIn(context, state.hub.url, state.hub.token, state.hub.password)
    const page = await context.newPage()
    await page.goto(new URL('/rows', state.hub.url).href, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="v2-row"]', { timeout: PAGE_WAIT_MS })
    return { page, context }
  })()
  let stopping = false
  const finish = async (target: string | null): Promise<void> => {
    if (stopping) return
    stopping = true
    clearInterval(poll)
    let failed: string | null = null
    try {
      await held.page.close()
      await held.context.close() // closing the context is what flushes the recording to disk
      const video = latestVideo(recordDir)
      if (video === null) {
        failed = `the browser wrote no video into ${recordDir}`
      } else {
        const out = target ?? join(stateDir, 'recorder.webm')
        mkdirSync(dirname(out), { recursive: true })
        renameSync(video, out)
      }
    } catch (error) {
      failed = errorMessage(error)
    } finally {
      await browser.close()
    }
    rmSync(join(stateDir, 'recorder.ready'), { force: true })
    rmSync(recordDir, { recursive: true, force: true })
    if (failed !== null) {
      console.error(`run-recorder: ${failed}`)
      process.exit(1)
    }
    process.exit(0)
  }
  writeJson(join(stateDir, 'recorder.ready'), { pid: process.pid })
  const poll = setInterval(() => {
    const asked = readStopRequest(stateDir)
    if (asked !== null) void finish(asked)
  }, 100)
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void finish(readStopRequest(stateDir)))
  }
  // Never reached: `finish` exits. This await keeps the child alive on its browser the way the hub stays alive on its listener.
  await new Promise(() => {})
}
