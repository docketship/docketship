import { ports } from '../ports/index.js'

export type HostAppearance = 'light' | 'dark'

export interface HostAppearanceDeps {
  platform: NodeJS.Platform
  run(cmd: string, args: string[]): Promise<string>
  /** One line per read that returns `null`. Absent: silent. */
  log?(line: string): void
}

const STDERR_LOG_CHARS = 200
const EMPTY_READ_ATTEMPTS = 3

export const execDefaults: HostAppearanceDeps['run'] = async (cmd, args) => (await ports().env.run(cmd, args, { timeoutMs: 2000 })).stdout

const defaultDeps: HostAppearanceDeps = {
  platform: process.platform,
  run: execDefaults,
  log: (line) => console.warn(line),
}

function field(error: unknown, key: string): unknown {
  return typeof error === 'object' && error !== null && key in error ? (error as Record<string, unknown>)[key] : undefined
}

/**
 * The Mac's light/dark setting, for pages that cannot read it themselves: T3's preview pane runs
 * pages in `chrome-headless-shell`, whose `prefers-color-scheme` is light whatever macOS says.
 * `defaults` prints `Dark` while macOS is dark and exits 1 with "... does not exist" on stderr while
 * it is light. Any other outcome (a timeout, an empty answer, an exit 1 with another message) is
 * `null` and logs one line, so a failed read never reads as light. `null` off macOS.
 *
 * A real answer is never empty. An empty stdout with no error means the bridge's event loop stalled
 * past the exec timeout while `defaults` ran (a derive blocks it for seconds, #569), so the read is
 * repeated, up to `EMPTY_READ_ATTEMPTS` times in all, before it counts as a failure.
 */
export async function readHostAppearance(deps: HostAppearanceDeps = defaultDeps): Promise<HostAppearance | null> {
  if (deps.platform !== 'darwin') return null
  const fail = (code: unknown, signal: unknown, stderr: string): null => {
    const head = stderr.slice(0, STDERR_LOG_CHARS).replace(/\s+/g, ' ')
    deps.log?.(`host appearance read failed: code=${String(code ?? null)} signal=${String(signal ?? null)} stderr=${head}`)
    return null
  }
  try {
    let out = ''
    for (let attempt = 0; attempt < EMPTY_READ_ATTEMPTS && out === ''; attempt++) {
      out = (await deps.run('defaults', ['read', '-g', 'AppleInterfaceStyle'])).trim()
    }
    return out === 'Dark' ? 'dark' : fail(0, null, `unexpected stdout: ${out}`)
  } catch (error) {
    const stderr = String(field(error, 'stderr') ?? '')
    if (field(error, 'code') === 1 && /does not exist/i.test(stderr)) return 'light'
    return fail(field(error, 'code'), field(error, 'signal'), stderr || (error instanceof Error && error.message) || '')
  }
}
