// docketship#405: the real files and process behind `createNightlyEvals` (nightly-evals.ts). The eval script runs on this hub's node, in the checkout that holds `evals/`, through the env port.
// A bundled hub (`dist/cli.js`) finds that checkout by walking up from its own file; a hub installed without `evals/` has no checkout, so each night reads "no score".
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ports, RunError } from '../../../src/ports/index.js'
import { createNightlyEvals, type NightlyEvalFiles, type NightlyEvals } from './nightly-evals.ts'

/** The nearest directory above `from` that holds `evals/run.ts`; `from`'s own directory when none does. */
export function findEvalsRoot(from: string, exists: (path: string) => boolean = existsSync): string {
  const start = dirname(from)
  for (let dir = start; ; dir = dirname(dir)) {
    if (exists(join(dir, 'evals', 'run.ts'))) return dir
    if (dirname(dir) === dir) return start
  }
}

const liveEvalFiles: NightlyEvalFiles = {
  exists: (path) => existsSync(path),
  read: (path) => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return null
    }
  },
  list: (dir) => {
    try {
      return readdirSync(dir)
    } catch {
      return []
    }
  },
}

/** `stateDir` is the hub's state directory; each night's output goes under `<stateDir>/evals`. */
export function createLiveNightlyEvals(stateDir: string, at: string = fileURLToPath(import.meta.url)): NightlyEvals {
  return createNightlyEvals({
    root: findEvalsRoot(at),
    dir: join(stateDir, 'evals'),
    files: liveEvalFiles,
    run: async (args, { cwd, timeoutMs, env }) => {
      try {
        await ports().env.run(process.execPath, args, { cwd, timeoutMs, tailLines: 20, env: { ...ports().env.all(), ...env } })
        return { exitCode: 0 }
      } catch (error) {
        // A non-zero exit and a stopped child both reject with a RunError; any other failure means the child never started.
        if (error instanceof RunError && !error.killed && typeof error.code === 'number') return { exitCode: error.code }
        if (error instanceof RunError && (error.killed || error.signal !== null)) return { exitCode: null }
        throw error
      }
    },
  })
}
