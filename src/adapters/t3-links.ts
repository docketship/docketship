// docketship#2542: the real ports behind `docketship t3-links`. The only place the command spawns `t3`.
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { T3LinksPorts } from '../cli/commands/t3-links-cli.js'
import { runProgram } from './process.ts'

const T3_TIMEOUT_MS = 30_000

/**
 * The `t3` that runs `environment list`. The standalone `~/.local/bin/t3` can predate the `environment` command (0.1.1 does), so the newest
 * `~/.t3/runtime/versions/<version>/t3` comes before `t3` on PATH; `--t3 <path>` names one outright (Mini's runs from the Nightly app).
 */
function t3Binary(): string {
  const versions = join(homedir(), '.t3', 'runtime', 'versions')
  try {
    const newest = readdirSync(versions)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .reverse()
      .map((name) => join(versions, name, 't3'))
      .find((path) => existsSync(path))
    if (newest !== undefined) return newest
  } catch {
    // no runtime directory: fall back to PATH
  }
  return 't3'
}

export function nodeT3LinksPorts(): T3LinksPorts {
  return {
    async listEnvironments(t3Path) {
      return (await runProgram(t3Path ?? t3Binary(), ['environment', 'list', '--json'], { timeoutMs: T3_TIMEOUT_MS })).stdout
    },
    now: () => new Date(),
    async notify(title, message) {
      // The text goes in as argv, so no AppleScript string escaping is needed.
      await runProgram(
        'osascript',
        ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', '--', title, message],
        { timeoutMs: T3_TIMEOUT_MS },
      )
    },
  }
}
