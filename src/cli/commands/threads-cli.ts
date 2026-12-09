// ALIVE-237 (#237). Wired as `docketship threads`: the production caller of buildRows. Prints every live T3 thread with its flag,
// judged against the `stall_limit` its repo's registry entry resolves to (CONFIG-5, #199).
import { loadConfig } from '../../config/config.js'
import { EMPTY_DEFAULT_CONFIG, loadDefaultConfig } from '../../policy/default-config.js'
import { POLICY_KEYS } from '../../policy/keys.js'
import { resolvePolicy } from '../../policy/resolver.js'
import { defaultT3DbPath } from '../../t3/db.js'
import { readAllT3Threads } from '../../producer/picker/push.js'
import { layoutFor } from '../../config/local-config.js'
import { readRegistry } from '../../config/registry.js'
import { parseStallLimit } from '../../producer/common/stall-limit.js'
import { buildRows, renderRows } from '../../producer/threads/report.js'
import type { T3Thread } from '../../producer/common/t3db.js'
import { transcriptRoots } from '../../producer/threads/transcripts.js'
import { ports } from '../../ports/index.js'

import { errorMessage } from '../../util/errors.js'
import { parseCommandArgs } from '../args.js'
export interface ThreadsIo {
  out(text: string): void
  err(text: string): void
  /** The T3 threads to report. Defaults to every thread in T3's state db. */
  readThreads?: () => T3Thread[]
  /** Where transcripts are searched. Defaults to `transcriptRoots()`. */
  roots?: string[]
  now?: Date
}

const USAGE = 'usage: docketship threads [--config <path>]\n'

export async function runThreads(argv: string[], io: ThreadsIo): Promise<number> {
  const parsed = parseCommandArgs(argv, { options: {}, allowPositionals: true }, io, USAGE)
  if (parsed === undefined) return 1
  const { configPath, positionals: rest } = parsed
  if (rest.length > 0) {
    io.err(USAGE)
    return 1
  }
  try {
    const config = loadConfig(configPath)
    const defaults = config.defaultConfigPath === undefined ? EMPTY_DEFAULT_CONFIG : loadDefaultConfig(config.defaultConfigPath)
    // The repo override file (CONFIG-2) is not read here; the registry entry and the default config set the limit.
    const limits = new Map<string, number>()
    for (const entry of readRegistry(config.registryPath, undefined, layoutFor(config))) {
      const override = Object.fromEntries(POLICY_KEYS.flatMap((key) => (entry[key] === undefined ? [] : [[key, entry[key]]])))
      limits.set(entry.dir, parseStallLimit(resolvePolicy(defaults, override).stall_limit.value, (message) => io.err(`${entry.name}: ${message}\n`)))
    }
    const packageLimit = parseStallLimit(resolvePolicy(defaults).stall_limit.value, (message) => io.err(`${message}\n`))
    const threads = (io.readThreads ?? (() => readAllT3Threads(defaultT3DbPath())))()
    const rows = buildRows(threads, {
      roots: io.roots ?? transcriptRoots(),
      now: io.now ?? new Date(ports().clock.now()),
      stallLimitMin: (thread) => limits.get(thread.workspaceRoot) ?? packageLimit,
    })
    io.out(`${renderRows(rows)}\n`)
    return 0
  } catch (error) {
    io.err(`${errorMessage(error)}\n`)
    return 1
  }
}

export function threadsMain(argv: string[]): Promise<number> {
  return runThreads(argv, { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) })
}
