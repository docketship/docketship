// docketship#3305: the real effects behind `docketship update`: npm, launchctl and systemctl. The orchestrator (`src/onboard/update.ts`) takes them as `UpdateDeps`.
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import type { UpdateDeps } from '../onboard/update.js'
import { RunError } from '../ports/types.js'
import { errorMessage } from '../util/errors.js'
import { realCliPath } from './join-live.js'
import { runProgram } from './process.js'
import { servicesInstalledOn } from './setup-live.js'

const NPM_TIMEOUT_MS = 300_000
const RESTART_TIMEOUT_MS = 30_000
/** The newly installed docketship restarts up to two services, each with up to three 30 s steps. */
const REFRESH_TIMEOUT_MS = 240_000

export function realUpdateDeps(out: (line: string) => void, err: (line: string) => void): UpdateDeps {
  const home = homedir()
  const uid = process.getuid?.() ?? 0
  return {
    platform: process.platform,
    uid,
    home,
    readFile: (path) => {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return undefined
      }
    },
    writeFile: (path, content, mode) => {
      try {
        writeFileSync(path, content, { mode })
        chmodSync(path, mode)
        return { ok: true }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
    },
    run: async (file, args) => {
      try {
        const result = await runProgram(file, args, { timeoutMs: file === 'npm' ? NPM_TIMEOUT_MS : file === 'docketship' ? REFRESH_TIMEOUT_MS : RESTART_TIMEOUT_MS })
        return { ok: true, stdout: result.stdout }
      } catch (error) {
        return { ok: false, message: errorMessage(error), stdout: error instanceof RunError ? error.stdout : '' }
      }
    },
    servicesInstalled: () => servicesInstalledOn(home, realCliPath(), uid),
    out,
    err,
  }
}
