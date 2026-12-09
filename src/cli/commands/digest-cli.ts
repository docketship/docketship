// docketship#4096: `docketship digest --repo <owner/repo> [--hub-store <path>] [--config <path>]` prints the repo's daily status from the hub store: the four autonomy rates today against the
// 14 days before, the visible rows by section, and the launches since 00:00 UTC. It reads `hub.sqlite` read-only, so run it on the hub host (or pass `--hub-store`). It sends nothing anywhere
// and makes no model call (reqts/agent-scorecard.md, "docketship digest").
import { existsSync, readFileSync } from 'node:fs'
import { openDigestStore } from '../../adapters/digest-store.js'
import { DEFAULT_STATE_DIR } from '../../config/config.js'
import { parseCommandArgs } from '../args.js'
import { formatDigest } from '../../core/digest.js'
import { dayOf, NORMAL_DAYS, rates, shiftDay } from '../../core/scorecard.js'
import type { DigestStore } from '../../ports/digest-store.js'
import { ports } from '../../ports/index.js'
import { errorMessage } from '../../util/errors.js'
import { hubStorePathIn } from '../../../packages/hub/src/repo-rename.js'

const USAGE = 'usage: docketship digest --repo <owner/repo> [--hub-store <path>] [--config <path>]\n'

export interface DigestIo {
  out(text: string): void
  err(text: string): void
  now(): Date
  exists(path: string): boolean
  /** The parsed JSON file at `path`; undefined when it does not exist. */
  readJson(path: string): unknown
  /** The store file at `path`, read-only. The command closes it. */
  open(path: string): DigestStore
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The hub store file: `--hub-store`, else the hub store in the config's `stateDir` (the default state directory when the config names none). Reads no other key of the config. */
function storePathOf(flag: string | undefined, config: unknown): string {
  if (flag !== undefined) return flag
  const stateDir = isRecord(config) && typeof config.stateDir === 'string' && config.stateDir !== '' ? config.stateDir : DEFAULT_STATE_DIR
  return hubStorePathIn(stateDir)
}

/** 0: printed. 1: the store is missing or unreadable. 2: usage. */
export async function runDigest(argv: string[], io: DigestIo): Promise<number> {
  const parsed = parseCommandArgs(argv, { options: { repo: { type: 'string' }, 'hub-store': { type: 'string' } }, allowPositionals: true }, io, USAGE)
  if (parsed === undefined) return 2
  const { configPath, values, positionals } = parsed
  const repo = values.repo
  if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) || positionals.length > 0) {
    io.err(USAGE)
    return 2
  }
  let path: string
  try {
    path = storePathOf(typeof values['hub-store'] === 'string' ? values['hub-store'] : undefined, values['hub-store'] === undefined ? io.readJson(configPath) : undefined)
  } catch (error) {
    io.err(`could not read the config at ${configPath}: ${errorMessage(error)}\n`)
    return 1
  }
  if (!io.exists(path)) {
    io.err(`no hub store at ${path}: run this on the hub host, or pass --hub-store\n`)
    return 1
  }
  const today = dayOf(io.now().toISOString())
  let store: DigestStore | undefined
  try {
    store = io.open(path)
    io.out(
      formatDigest({
        repo,
        today,
        rates: rates(store.days(repo, shiftDay(today, -NORMAL_DAYS), today), today),
        sections: store.rowsBySection(repo),
        launches: store.launchesSince(repo, `${today}T00:00:00.000Z`),
      }),
    )
    return 0
  } catch (error) {
    io.err(`could not read the hub store at ${path}: ${errorMessage(error)}\n`)
    return 1
  } finally {
    store?.close()
  }
}

/** The `digest` subcommand of `docketship`, against the real clock and files. */
export async function digestMain(argv: string[]): Promise<number> {
  return runDigest(argv, {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    now: () => new Date(ports().clock.now()),
    exists: existsSync,
    readJson: (path) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined),
    open: openDigestStore,
  })
}
