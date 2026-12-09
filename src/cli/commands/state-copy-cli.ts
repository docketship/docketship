// #2812 (epic #2591, #2634): `docketship state copy --to <url> [--from <url>]` copies every key, record set and log of one state store into another, so a store can move to another sqlite
// file. `--from` defaults to the config's `stateStore.url`, else DOCKETSHIP_STATE_URL.
// The source opens read-only. The command prints store kinds and counts, never a URL. `reqts/hub-event-derive.md` "Migration" holds the cutover order; this command runs no cutover step.
import { loadConfig, type Config } from '../../config/config.js'
import { readEnv } from '../../config/env-file.js'
import { parseCommandArgs } from '../args.js'
import { copyState } from '../../state/state-copy.js'
import type { StateStore } from '../../state/state-store.js'
import { errorMessage } from '../../util/errors.js'

const USAGE = 'usage: docketship state copy --to <url> [--from <url>] [--config <path>]\n  a url is sqlite:<path> or memory:; --from defaults to stateStore.url in the config, else DOCKETSHIP_STATE_URL\n'

export interface StateCopyIo {
  /** Opens the backend `url` names; the real caller passes `openStateStore`, a test a memory store. */
  open(url: string, opts: { readOnly?: boolean }): StateStore
  loadConfig?: (path: string) => Config
  /** The env the source URL falls back to; the real caller passes `process.env`. */
  env?: Record<string, string | undefined>
  out(text: string): void
  err(text: string): void
}

/** The store kind a URL names (`sqlite`, `memory`), with no path. */
const kindOf = (url: string): string => /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase() ?? 'unknown'

export async function runStateCopy(argv: string[], io: StateCopyIo): Promise<number> {
  const parsed = parseCommandArgs(argv, { options: { from: { type: 'string' }, to: { type: 'string' } }, allowPositionals: true }, io, USAGE)
  if (parsed === undefined) return 1
  const { configPath, values, positionals: [subcommand, extra] } = parsed
  const to = values.to
  if (subcommand !== 'copy' || extra !== undefined || typeof to !== 'string' || to === '') {
    io.err(USAGE)
    return 2
  }
  const from = typeof values.from === 'string' && values.from !== '' ? values.from : (io.loadConfig ?? loadConfig)(configPath).stateStore?.url ?? (io.env === undefined ? undefined : readEnv(io.env, 'STATE_URL'))
  if (from === undefined || from === '') {
    io.err('no source state store: pass --from, or set stateStore.url in the config or DOCKETSHIP_STATE_URL\n')
    return 1
  }
  if (from === to) {
    io.err('--from and --to name the same store\n')
    return 2
  }
  // The caller closes what `open` returns: a memory store's close clears its data.
  try {
    const source = io.open(from, { readOnly: true })
    const target = io.open(to, {})
    const report = await copyState(source, target)
    io.out(`copied from ${kindOf(from)} to ${kindOf(to)}: read ${report.keys} keys, ${report.sets} record sets (${report.records} records), ${report.logs} logs (${report.entries} entries)\n`)
    io.out(`wrote ${report.written.keys} keys, ${report.written.records} records, ${report.written.entries} entries\n`)
    return 0
  } catch (err) {
    io.err(`state copy failed: ${errorMessage(err)}\n`)
    return 1
  }
}
