// docketship#3339: `docketship repo-rename <old> <new> [--dry-run] [--local] [--config <path>] [--state-store <url>] [--hub-store <path>]` moves every stored key and value from one GitHub repo slug
// to another, in one pass, and prints a count per key family. Run it on the hub host: it opens the hub store (`hub.sqlite`) and the shared state store directly, so stop the hub before a non-dry run
// (`reqts/repo-rename.md` holds the order). `--dry-run` opens both read-only and is safe against a live hub. `--local` skips both stores and moves only this machine's registry file and its config
// alias, for every machine that is not the hub host. A second run finds nothing to change.
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { DEFAULT_STATE_DIR } from '../../config/config.js'
import { parseSlugPair, renameValue, type SlugPair } from '../../core/repo-rename.js'
import { readEnv } from '../../config/env-file.js'
import { createJournal, type JournalFiles } from '../../../packages/hub/src/journal.js'
import { hubStorePathIn, renameHubStore } from '../../../packages/hub/src/repo-rename.js'
import { writeJson } from '../../state/json-file.js'
import { openHubStore } from '../../adapters/hub-store.js'
import { parseCommandArgs } from '../args.js'
import { ports } from '../../ports/index.js'
import type { HubStore } from '../../ports/hub-store.js'
import { openStateStore } from '../../state/open-state-store.js'
import { renameStateStore } from '../../state/repo-rename.js'
import type { StateStore } from '../../state/state-store.js'
import { errorMessage } from '../../util/errors.js'

const USAGE =
  'usage: docketship repo-rename <old owner/repo> <new owner/repo> [--dry-run] [--local] [--config <path>] [--state-store <url>] [--hub-store <path>]\n' +
  '  --dry-run  count what would change and write nothing (safe against a live hub)\n' +
  '  --local    move only this machine\'s registry file and config alias; skip the stores\n'

export interface RepoRenameIo {
  open: {
    /** The shared state store at `url`. The caller closes it through `release`. */
    state(url: string, opts: { readOnly: boolean }): StateStore
    hub(path: string, opts: { readOnly: boolean }): HubStore
  }
  /** The parsed JSON file at `path`; undefined when it does not exist. */
  readJson(path: string): unknown
  /** Whether a file exists; the hub store is never created by this command. */
  exists(path: string): boolean
  /** Replaces the JSON file at `path` as one step, keeping its permission bits. */
  writeJson(path: string, value: unknown): void
  /** The env the state store URL falls back to. */
  env?: Record<string, string | undefined>
  now(): Date
  newId(): string
  /** Closes what `open` returned. */
  release?(): Promise<void>
  out(text: string): void
  err(text: string): void
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

interface Targets {
  stateUrl: string | undefined
  hubPath: string
  registryPath: string | undefined
}

/** The three places a run reads, from the config file's own keys and the flags. Reads no other key, so a password in the config never reaches a message. */
function targetsOf(config: unknown, flags: { stateStore?: string; hubStore?: string }, env: Record<string, string | undefined> | undefined): Targets {
  const raw = isRecord(config) ? config : {}
  const stateStore = isRecord(raw.stateStore) && typeof raw.stateStore.url === 'string' ? raw.stateStore.url : undefined
  const stateDir = typeof raw.stateDir === 'string' && raw.stateDir !== '' ? raw.stateDir : DEFAULT_STATE_DIR
  return {
    stateUrl: flags.stateStore ?? stateStore ?? (env === undefined ? undefined : readEnv(env, 'STATE_URL')),
    hubPath: flags.hubStore ?? hubStorePathIn(stateDir),
    registryPath: typeof raw.registryPath === 'string' && raw.registryPath !== '' ? raw.registryPath : undefined,
  }
}

const noFiles: JournalFiles = { read: async () => null, write: async () => undefined, days: async () => [] }

function printFamilies(io: RepoRenameIo, title: string, counts: Record<string, number>, suffix: string): void {
  const names = Object.keys(counts).sort()
  if (names.length === 0) return
  io.out(`${title}\n`)
  for (const name of names) io.out(`  ${name}: ${counts[name]}${suffix}\n`)
}

/** 0: counted, or applied. 1: a store or file could not be read or written. 2: usage. */
export async function runRepoRename(argv: string[], io: RepoRenameIo): Promise<number> {
  const parsed = parseCommandArgs(
    argv,
    { options: { 'dry-run': { type: 'boolean' }, local: { type: 'boolean' }, 'state-store': { type: 'string' }, 'hub-store': { type: 'string' } }, allowPositionals: true },
    io,
    USAGE,
  )
  if (parsed === undefined) return 2
  const { configPath, values, positionals } = parsed
  let pair: SlugPair
  try {
    if (positionals.length !== 2) throw new Error('expected two arguments')
    pair = parseSlugPair(positionals[0]!, positionals[1]!)
  } catch (error) {
    io.err(`${errorMessage(error)}\n${USAGE}`)
    return 2
  }
  const apply = values['dry-run'] !== true
  const local = values.local === true
  const families: Record<string, number> = {}
  const history: Record<string, number> = {}
  const skipped: string[] = []
  const add = (into: Record<string, number>, from: Record<string, number>): void => {
    for (const [name, count] of Object.entries(from)) into[name] = (into[name] ?? 0) + count
  }
  try {
    const config = io.readJson(configPath)
    const targets = targetsOf(config, { ...(typeof values['state-store'] === 'string' ? { stateStore: values['state-store'] } : {}), ...(typeof values['hub-store'] === 'string' ? { hubStore: values['hub-store'] } : {}) }, io.env)
    let state: StateStore | undefined
    if (!local) {
      if (targets.stateUrl === undefined || targets.stateUrl === '') {
        io.err('no state store: set stateStore.url in the config, DOCKETSHIP_STATE_URL, or pass --state-store\n')
        return 1
      }
      const hubHere = io.exists(targets.hubPath)
      if (!hubHere && apply) {
        io.err(`no hub store at ${targets.hubPath}: run this on the hub host, or pass --hub-store\n`)
        return 1
      }
      state = io.open.state(targets.stateUrl, { readOnly: !apply })
      const stateReport = await renameStateStore(state, pair, { apply, warn: (message) => io.err(`${message}\n`) })
      add(families, stateReport.families)
      add(history, stateReport.history)
      if (hubHere) {
        const hubReport = renameHubStore(io.open.hub(targets.hubPath, { readOnly: !apply }), pair, { apply })
        add(families, hubReport.families)
        add(history, hubReport.history)
      } else {
        skipped.push(`hub store: not found at ${targets.hubPath} (run on the hub host, or pass --hub-store); skipped`)
      }
    }
    // The registry file and the config alias.
    if (targets.registryPath !== undefined) {
      const entries = io.readJson(targets.registryPath)
      if (Array.isArray(entries)) {
        const next = entries.map((entry) => renameValue(entry, pair))
        const changed = next.filter((entry) => entry.changed).length
        if (changed > 0) {
          families['registry projects.json'] = changed
          if (apply) io.writeJson(targets.registryPath, next.map((entry) => entry.value))
        }
      }
    }
    if (isRecord(config)) {
      const held = Array.isArray(config.repoAliases) ? (config.repoAliases as unknown[]) : []
      const known = held.some((alias) => isRecord(alias) && alias.from === pair.from && alias.to === pair.to)
      if (!known) {
        families['config repoAliases'] = 1
        if (apply) io.writeJson(configPath, { ...config, repoAliases: [...held, { from: pair.from, to: pair.to }] })
      }
    }

    io.out(`repo-rename ${pair.from} -> ${pair.to}${apply ? '' : ' (dry run)'}${local ? ' (this machine only)' : ''}\n`)
    printFamilies(io, apply ? 'changed:' : 'would change:', families, '')
    for (const line of skipped) io.out(`${line}\n`)
    printFamilies(io, 'left as written (history; the journal and leases are not rewritten):', history, '')
    const total = Object.values(families).reduce((sum, count) => sum + count, 0)
    if (total === 0) io.out('nothing to change\n')
    else io.out(`${total} ${apply ? 'changed' : 'to change'}\n`)

    if (apply && total > 0 && state !== undefined) {
      const journal = createJournal({ store: state, files: noFiles, now: io.now, newId: io.newId })
      await journal.append({ threadId: 'repo-rename', subject: `repo:${pair.from}`, kind: 'repo.rename', source: 'repo-rename', at: io.now().toISOString(), durationMs: 0, inputs: { from: pair.from, to: pair.to }, output: { families }, outcome: 'renamed' })
    }
    return 0
  } catch (error) {
    io.err(`repo-rename failed: ${errorMessage(error)}\n`)
    return 1
  } finally {
    await io.release?.()
  }
}

/** The `repo-rename` subcommand of `docketship`, against the real stores and files. */
export async function repoRenameMain(argv: string[], over: Partial<Pick<RepoRenameIo, 'out' | 'err'>> = {}): Promise<number> {
  const opened: Array<{ close(): Promise<void> | void }> = []
  const io: RepoRenameIo = {
    open: {
      state: (url, opts) => {
        const store = openStateStore(url, opts)
        opened.push(store)
        return store
      },
      hub: (path, opts) => {
        const store = openHubStore({ path, ...(opts.readOnly ? { readOnly: true } : {}) })
        opened.push(store)
        return store
      },
    },
    exists: (path) => existsSync(path),
    readJson: (path) => (existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as unknown) : undefined),
    writeJson: (path, value) => writeJson(path, value, { mode: statSync(path).mode & 0o777 }),
    env: ports().env.all(),
    now: () => new Date(ports().clock.now()),
    newId: () => randomUUID(),
    release: async () => {
      for (const store of opened.splice(0)) await store.close()
    },
    out: over.out ?? ((text) => process.stdout.write(text)),
    err: over.err ?? ((text) => process.stderr.write(text)),
  }
  return runRepoRename(argv, io)
}
