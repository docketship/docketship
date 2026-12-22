// reqts/frame-loader.md: `docketship frame preview` puts this checkout's wall page on the real frame. It builds `src/frame/page/`, sends the files to the frame server, and sends them again on each save;
// the page keeps reading live data from that server. Ctrl-C ends the preview, and the server ends it by itself an hour after the last save.
import { existsSync, readFileSync, watch } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { errorMessage } from '../util/errors.js'
import type { FrameBuild } from './versions.js'

const PREVIEW_USAGE = 'usage: docketship frame preview [--to <http://host:8975>] [--token-file <path>]   (run it inside a docketship checkout)\n'
/** An editor writes a file in several steps; one build follows the last. */
const SETTLE_MS = 200
const SEND_TIMEOUT_MS = 10_000

export interface PreviewDeps {
  out(text: string): void
  err(text: string): void
  fetch: typeof fetch
  build(): Promise<FrameBuild>
  /** Calls back after each save under the page's sources; returns the stop. */
  watch(changed: () => void): () => void
  /** Resolves when the user ends the command. */
  stopped: Promise<void>
}

/** Sends one build after another until `stopped`; a build or a send that fails is printed and leaves the last good preview up. */
export async function runPreview(to: string, token: string, deps: PreviewDeps): Promise<number> {
  const call = async (method: 'POST' | 'DELETE', body?: FrameBuild): Promise<void> => {
    const res = await deps.fetch(`${to}/preview`, { method, headers: { cookie: `docketship-frame=${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) })
    if (res.status === 401) throw new Error('the frame server refused the token')
    if (res.status === 404) throw new Error('the frame server is older than this command and takes no preview')
    if (!res.ok) throw new Error(`the frame server answered ${res.status}`)
  }
  const send = async (): Promise<boolean> => {
    try {
      await call('POST', await deps.build())
      deps.out('sent; the frame shows it within 15 s\n')
      return true
    } catch (error) {
      deps.err(`not sent: ${errorMessage(error)}\n`)
      return false
    }
  }
  if (!(await send())) return 1
  deps.out('watching src/frame/page/; Ctrl-C puts the live page back\n')
  // One send at a time, so an older build never lands after a newer one.
  let queue: Promise<unknown> = Promise.resolve()
  const stop = deps.watch(() => { queue = queue.then(send) })
  await deps.stopped
  stop()
  await queue
  try {
    await call('DELETE')
    deps.out('the live page is back within 15 s\n')
    return 0
  } catch (error) {
    deps.err(`the preview is still up: ${errorMessage(error)}; it ends by itself an hour after the last save\n`)
    return 1
  }
}

/** The frame server beside the hub: the hub's host on the frame's port. */
export function frameUrlOf(hubUrl: string, port: number): string {
  return `http://${new URL(hubUrl).hostname}:${port}`
}

export async function previewMain(argv: string[], io: { out(text: string): void; err(text: string): void; fetch: typeof fetch; hubUrl: string | null; port: number; cwd: string }): Promise<number> {
  const flags = new Map<string, string>()
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]]
    if ((flag !== '--to' && flag !== '--token-file') || value === undefined) {
      io.err(PREVIEW_USAGE)
      return 2
    }
    flags.set(flag, value)
  }
  const to = flags.get('--to') ?? (io.hubUrl === null ? undefined : frameUrlOf(io.hubUrl, io.port))
  if (to === undefined || !/^https?:\/\//.test(to)) {
    io.err(`frame preview: no hub is configured to find the frame server beside; pass --to\n${PREVIEW_USAGE}`)
    return 2
  }
  const pageDir = join(io.cwd, 'src', 'frame', 'page')
  if (!existsSync(join(pageDir, 'main.ts'))) {
    io.err(`frame preview: ${pageDir} holds no page source\n${PREVIEW_USAGE}`)
    return 2
  }
  const tokenFile = flags.get('--token-file') ?? join(homedir(), '.config', 'docketship', 'frame-token')
  let token = ''
  try {
    token = readFileSync(tokenFile, 'utf8').trim()
  } catch {
    // An empty token is reported below.
  }
  if (token === '') {
    io.err(`frame preview: no token at ${tokenFile}; copy ~/.config/docketship/frame-token from the machine that runs \`docketship frame\`\n`)
    return 2
  }
  const { buildFramePage } = await import('./build-bundle.js')
  io.out(`previewing on ${to}\n`)
  return runPreview(to.replace(/\/+$/, ''), token, {
    ...io,
    build: () => buildFramePage(pageDir),
    watch: (changed) => {
      let timer: NodeJS.Timeout | undefined
      const watcher = watch(pageDir, { recursive: true }, () => {
        clearTimeout(timer)
        timer = setTimeout(changed, SETTLE_MS)
      })
      return () => {
        clearTimeout(timer)
        watcher.close()
      }
    },
    stopped: new Promise((resolve) => {
      process.once('SIGINT', () => resolve())
      process.once('SIGTERM', () => resolve())
    }),
  })
}
