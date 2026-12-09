// #1014. Wired as `docketship explain <subject>`: one row's whole story from the records the bridge already keeps.
// Read-only: it opens picker.db through a read-only handle and writes nothing. The row log (#2132) comes from the shared state store, or `state.db` beside picker.db.
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { DatabaseSync } from 'node:sqlite'
import { defaultLedgerPath } from '../../audit/ledger-source.js'
import { openRowLogStore, type RowLogStoreIo } from '../../audit/row-log-source.js'
import { DEFAULT_CONFIG_DIR, loadConfig } from '../../config/config.js'
import { hubTargetOf, type HubTargetSource } from '../../config/env-file.js'
import { hubGet } from '../../github-writes/hub-get.js'
import { ports } from '../../ports/index.js'
import { causeParts, decisionParts, rowLogSubjectOf } from '../../../packages/hub/src/rows/row-log.js'
import { readSharedRowLog } from '../../../packages/hub/src/rows/shared-row-log.js'
import { createT3Client } from '../../t3/client.js'
import type { RemoteShellThread } from '../../t3/client.js'
import { createEnvironmentClients, LOCAL_ENVIRONMENT_ID, resolveEnvironments } from '../../t3/environments.js'
import type { EnvironmentClient } from '../../t3/environments.js'
import { heldReadSource, type HeldRead } from '../../t3/held-read-store.js'
import { readT3ConnectEnvironments } from '../../t3/t3-connect.js'
import { subjectOf } from '../../core/work.js'

import { errorMessage } from '../../util/errors.js'
/** #1329: one thread as the remote T3 shell answered it (a read this command just made, so always live; #1351): the `status` and `latestRunId` the derive reads (`factsOf`, `src/t3/remote-threads.ts`). */
interface RemoteShellThreadRead {
  id: string
  status: string
  latestRunId: string | null
  /** The PRs the shell links to the thread; a thread whose id names no `dk.` subject is still the subject's when one of these names it. */
  pulls: ReadonlyArray<{ repo: string; number: number }>
  /** #1361: set on a thread of the bridge's last good read, never on a live one: the instant of that read. */
  lastGoodAt?: string
}

/** One remote environment's shell read; `problem` is why it did not answer, and its `threads` are then the ones it listed. */
interface RemoteShellRead {
  /** The configured environment id, which keys the bridge's last good read of it (#1361). */
  id?: string
  environment: string
  problem: string | null
  threads: ReadonlyArray<RemoteShellThreadRead>
}

export interface ExplainIo extends RowLogStoreIo, HubTargetSource {
  /** docketship#2363: used for the hub reads. Default: the ports' `fetch`. */
  fetch?: typeof fetch
  out(text: string): void
  err(text: string): void
  /** The live page's build id; null when the page does not answer. Default: `data-build-id` on `--page-url` when given, else the hub's build id when a hub is configured, else none. */
  buildId?: () => Promise<string | null>
  /** `origin/develop`'s short sha in the current checkout; null when git cannot answer. */
  developHead?: () => string | null
  /** #1329: each remote environment's T3 shell, as it answered. Default: read each remote in the config and each environment T3 Connect lists. */
  remoteShells?: () => Promise<ReadonlyArray<RemoteShellRead>>
  /** The config the default `remoteShells` reads. Default: `config.json` in the bridge's config directory. */
  configPath?: string
  /** The environment the default `remoteShells` reads the token variables from, and `DOCKETSHIP_HUB_URL` and `DOCKETSHIP_HUB_TOKEN` from. Default: this process's. */
  env?: NodeJS.ProcessEnv
}

const USAGE = 'usage: docketship explain <subject> [--ledger-db <path>] [--page-url <url>] [--json]\n'
const TRANSITIONS = 5
const ATTEMPTS = 5
const AUTOMATION = 12

interface TransitionRow {
  at: string
  entry_json: string
}

interface AttemptRow {
  at: string
  layer: string
  entry_json: string
}

interface AutomationRow {
  at: string
  rule: string
  status: string
  key: string | null
  value: string | null
  thread_id: string
}

interface LaunchRow {
  thread_id: string
  kind: string
  branch: string | null
}

/** `field: before -> after` for a transition, or `rule outcome: detail` for an attempt. */
function summaryOf(kind: 'transition' | 'attempt', layer: string, raw: string): string {
  let entry: Record<string, unknown>
  try {
    entry = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return '(unreadable entry)'
  }
  if (kind === 'transition') {
    const before = (entry.before ?? {}) as Record<string, unknown>
    const after = (entry.after ?? {}) as Record<string, unknown>
    const fields = ['section', 'need', 'label', 'facts', 'work'] as const
    const changed = fields
      .filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]))
      .map((field) => `${field}: ${show(before[field])} -> ${show(after[field])}`)
    // STL-2: every line of a story or epic names its state and the table row that decided it.
    // STL-3: and the window the change was observed in and the events that may have caused it.
    return [...changed, ...decisionParts(entry.before === null || entry.before === undefined ? null : before, after), ...causeParts(entry)].join('; ')
  }
  const op = layer === 'action' ? entry.op : entry.rule
  const why = layer === 'action' ? (entry.reason ?? entry.error) : entry.detail
  return `${show(op)} ${show(entry.outcome)}${typeof why === 'string' && why !== '' ? `: ${why}` : ''}`
}

const show = (value: unknown): string => (value === undefined || value === null ? '(none)' : Array.isArray(value) ? `[${value.join(',')}]` : String(value))

function query<T>(db: DatabaseSync, sql: string, ...params: Array<string | number>): T[] {
  try {
    return db.prepare(sql).all(...params) as T[]
  } catch {
    return []
  }
}

/** The newest core transition's after-snapshot: what the row reads now. */
function currentRowOf(transitions: readonly TransitionRow[]): Record<string, unknown> | null {
  for (const row of transitions) {
    try {
      const entry = JSON.parse(row.entry_json) as { after?: Record<string, unknown> }
      if (entry.after !== undefined) return entry.after
    } catch {
      continue
    }
  }
  return null
}

function shortTime(iso: string): string {
  const at = Date.parse(iso)
  return Number.isNaN(at) ? iso : new Date(at).toISOString().slice(0, 16).replace('T', ' ') + 'Z'
}

async function liveBuildId(url: string): Promise<string | null> {
  try {
    const res = await ports().env.fetch(url, { signal: AbortSignal.timeout(2000) })
    if (!res.ok) return null
    const html = await res.text()
    return /data-build-id="([^"]+)"/.exec(html)?.[1] ?? null
  } catch {
    return null
  }
}

const HubLogSchema = z.object({
  entries: z.array(z.object({ id: z.number(), at: z.string(), kind: z.enum(['transition', 'attempt']), layer: z.enum(['core', 'action', 'automation']), entry: z.record(z.string(), z.unknown()) })),
})
const HubSystemSchema = z.object({ buildId: z.string().optional() })

function gitDevelopHead(): string | null {
  try {
    const out = ports().git.runSync(['rev-parse', '--short', 'origin/develop'], { timeoutMs: 2000 }).stdout
    return out.trim() === '' ? null : out.trim()
  } catch {
    return null
  }
}

/** #1329: how long one remote may take to answer its shell before the section says so; the same 10 s the bridge's own remote read allows (`REMOTE_READ_TIMEOUT_MS`), since a tailnet round trip to a loaded machine runs past 5 s. */
const REMOTE_SHELL_TIMEOUT_MS = 10_000

/** One shell thread as `RemoteShellThreadRead`; `factsOf` (`src/t3/remote-threads.ts`) builds a run from the same `status` and `latestRunId`. */
function readOfShellThread(thread: RemoteShellThread): RemoteShellThreadRead {
  const pulls = (thread.pullRequests ?? []).map((p) => ({ repo: p.repository, number: p.number }))
  if (thread.branchPullRequest !== null && thread.branchPullRequest !== undefined) pulls.push({ repo: thread.branchPullRequest.repository, number: thread.branchPullRequest.number })
  return { id: thread.id, status: thread.status, latestRunId: thread.latestRunId ?? null, pulls }
}

/** docketship#1376: the label the section gives the environments T3 Connect lists, when it names the account rather than one environment. */
const T3_CONNECT_LABEL = 'T3 Connect'

/** One environment's shell read: its threads, or the reason it did not answer. */
async function readShellOf(env: EnvironmentClient): Promise<RemoteShellRead> {
  try {
    const read = env.client.threadShell
    if (read === undefined) return { id: env.id, environment: env.label, problem: 'its client cannot read threads', threads: [] }
    const shell = await read.call(env.client)
    return { id: env.id, environment: env.label, problem: null, threads: shell.threads.map(readOfShellThread) }
  } catch (error) {
    return { id: env.id, environment: env.label, problem: errorMessage(error), threads: [] }
  }
}

/** A thread id that an earlier read already lists is dropped from a later one, the key `withRemoteThreads` (`src/t3/remote-threads.ts`) merges the bridge's own and the remote threads on; the first read keeps it. */
function withoutRepeats(reads: ReadonlyArray<RemoteShellRead>): RemoteShellRead[] {
  const seen = new Set<string>()
  return reads.map((read) => ({ ...read, threads: read.threads.filter((thread) => !seen.has(thread.id) && seen.add(thread.id)) }))
}

/**
 * #1329: the remote environments of the bridge's config, read for their T3 shell only. The local environment is left out: a local thread's run status
 * is not this read. A remote whose token variable is unset is left out by `resolveEnvironments`, and one that does not answer is listed with its reason.
 * docketship#1376: the environments linked to T3 Connect (`t3Connect` in the config, #1342) are read the same way, after the configured ones; a thread both lists prints once.
 */
async function defaultRemoteShells(configPath: string, env: NodeJS.ProcessEnv): Promise<ReadonlyArray<RemoteShellRead>> {
  if (!existsSync(configPath)) return []
  let config
  try {
    config = loadConfig(configPath)
  } catch {
    return []
  }
  const resolved = resolveEnvironments(config, env, '', () => undefined).filter((e) => e.id !== LOCAL_ENVIRONMENT_ID)
  const clients = createEnvironmentClients(resolved, (opts) => createT3Client({ ...opts, requestTimeoutMs: REMOTE_SHELL_TIMEOUT_MS }))
  const skipped: RemoteShellRead[] = (config.environments ?? [])
    .filter((entry) => !resolved.some((e) => e.id === entry.id))
    .map((entry) => ({ id: entry.id, environment: entry.label ?? entry.id, problem: `skipped: ${entry.tokenEnv} is unset or empty`, threads: [] }))
  const configured = Promise.all(clients.map(readShellOf))
  const connect = config.t3Connect
  const connected = async (): Promise<RemoteShellRead[]> => {
    if (connect === undefined) return []
    try {
      const timed = (url: string | URL | Request, init?: RequestInit) => ports().env.fetch(url, { ...init, signal: AbortSignal.timeout(REMOTE_SHELL_TIMEOUT_MS) })
      const linked = await readT3ConnectEnvironments({ config: connect, env, fetch: timed, factory: (opts) => createT3Client({ ...opts, requestTimeoutMs: REMOTE_SHELL_TIMEOUT_MS }) })
      return await Promise.all(linked.map(readShellOf))
    } catch (error) {
      return [{ environment: T3_CONNECT_LABEL, problem: errorMessage(error), threads: [] }]
    }
  }
  const [reads, linked] = await Promise.all([configured, connected()])
  return [...withoutRepeats([...reads, ...linked]), ...skipped]
}

/** #1361: the threads the bridge held when `environmentId` last answered, each marked with that instant; null when the bridge left no record. */
function heldThreadsOf(held: ReadonlyMap<string, { takenAt: string; body: string }>, environmentId: string | undefined): RemoteShellThreadRead[] | null {
  const row = environmentId === undefined ? undefined : held.get(heldReadSource(environmentId))
  if (row === undefined) return null
  try {
    return (JSON.parse(row.body) as HeldRead).threads.map((thread) => ({ ...thread, lastGoodAt: row.takenAt }))
  } catch {
    return null
  }
}

/** True when a shell thread names the subject: its `dk.` id encodes it, or one of its PR links is the subject's PR. */
function shellThreadNames(subject: string, thread: RemoteShellThreadRead): boolean {
  if (subjectOf(thread.id) === subject) return true
  const pr = /^pr:([^#]+)#(\d+)$/.exec(subject)
  if (pr === null) return false
  const repo = pr[1]?.toLowerCase()
  const number = Number(pr[2])
  return thread.pulls.some((p) => p.repo.toLowerCase() === repo && p.number === number)
}

export async function explainMain(argv: string[], io: ExplainIo = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) }): Promise<number> {
  let ledgerDb = defaultLedgerPath()
  let pageUrl: string | null = null
  let json = false
  let subject: string | null = null
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--ledger-db') ledgerDb = argv[++i] ?? ledgerDb
    else if (arg === '--page-url') {
      pageUrl = argv[++i] ?? pageUrl
    }
    else if (arg === '--json') json = true
    else if (arg === '--help' || arg === '-h') {
      io.out(USAGE)
      return 0
    } else if (arg !== undefined && !arg.startsWith('-') && subject === null) subject = arg
    else {
      io.err(USAGE)
      return 1
    }
  }
  if (subject === null) {
    io.err(USAGE)
    return 1
  }
  // docketship#2363: with a hub configured the row log and the build id come from the hub, and picker.db only adds the launches, automation and held reads it still holds.
  const configPath = io.configPath ?? join(DEFAULT_CONFIG_DIR, 'config.json')
  const hub = hubTargetOf({ ...io, envFile: io.envFile ?? join(dirname(configPath), 'env') }, () => ports().env.all())
  const fetcher: typeof fetch = io.fetch ?? ((url, init) => ports().env.fetch(url, init))
  const haveLedger = existsSync(ledgerDb)
  if (!haveLedger && hub === null) {
    io.err(`no ledger at ${ledgerDb}\n`)
    return 1
  }
  const key = rowLogSubjectOf(subject)
  let transitions: TransitionRow[] = []
  let attempts: AttemptRow[] = []
  let hubBuildId: string | null = null
  try {
    let read: ReadonlyArray<{ id: number; at: string; kind: string; layer: string; entry: unknown }>
    if (hub !== null) {
      read = (await hubGet(hub, `/api/rows/${encodeURIComponent(subject)}/log`, HubLogSchema, fetcher)).entries
      hubBuildId = (await hubGet(hub, '/api/system', HubSystemSchema, fetcher)).buildId ?? null
    } else {
      const { store, close } = openRowLogStore(ledgerDb, { ...io, env: io.env ?? ports().env.all() })
      try {
        read = await readSharedRowLog(store, key)
      } finally {
        await close()
      }
    }
    // Newest first: `at`, then the read's position, which follows the stream order.
    const entries = [...read].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : b.id - a.id))
    transitions = entries.filter((e) => e.kind === 'transition').slice(0, TRANSITIONS).map((e) => ({ at: e.at, entry_json: JSON.stringify(e.entry) }))
    attempts = entries.filter((e) => e.kind === 'attempt').slice(0, ATTEMPTS).map((e) => ({ at: e.at, layer: e.layer, entry_json: JSON.stringify(e.entry) }))
  } catch (error) {
    io.err(`no row log for ${key}: ${errorMessage(error)}\n`)
    return 1
  }
  const db = haveLedger ? ports().state.openDb(ledgerDb, { readOnly: true }) : null
  let launches: LaunchRow[] = []
  let automation: AutomationRow[] = []
  const held = new Map<string, { takenAt: string; body: string }>()
  try {
    if (db !== null) {
      launches = query<LaunchRow>(db, 'select thread_id, kind, branch from launch where subject_key = ? order by created_at desc', subject)
      if (launches.length > 0) {
        const marks = launches.map(() => '?').join(',')
        automation = query<AutomationRow>(db, `select thread_id, rule, status, key, value, at from automation where thread_id in (${marks}) order by at desc limit ?`, ...launches.map((l) => l.thread_id), AUTOMATION)
      }
      for (const row of query<{ source: string; taken_at: string; body: string }>(db, "select source, taken_at, body from snapshot where source like 'remote-threads:%'")) held.set(row.source, { takenAt: row.taken_at, body: row.body })
    }
  } finally {
    db?.close()
  }
  // `--page-url` names the page to read; else the hub's own build; else no build is read (#4115: no bridge listens on a default port).
  const live = await (io.buildId ?? (pageUrl !== null ? () => liveBuildId(pageUrl) : async () => hubBuildId))()
  const head = (io.developHead ?? gitDevelopHead)()
  // #1361: an environment that did not answer lists the threads the bridge holds from its last good read; one that answered lists only its live read.
  const holdsNothing = new Set<string>()
  const remoteShell = (await (io.remoteShells ?? (() => defaultRemoteShells(io.configPath ?? join(DEFAULT_CONFIG_DIR, 'config.json'), io.env ?? ports().env.all())))()).map((read) => {
    const heldThreads = read.problem === null ? [] : heldThreadsOf(held, read.id)
    if (read.problem !== null && heldThreads === null) holdsNothing.add(read.environment)
    return { ...read, threads: [...read.threads, ...(heldThreads ?? [])].filter((thread) => shellThreadNames(subject, thread)) }
  })

  if (json) {
    io.out(`${JSON.stringify({ subject, key, row: currentRowOf(transitions), transitions, attempts, launches, automation, remoteShell, live: { build: live, develop: head } }, null, 2)}\n`)
    return 0
  }

  const row = currentRowOf(transitions)
  const lines: string[] = [`${subject}`, '']
  lines.push(row === null ? 'row: (no transition logged)' : `row: ${show(row.section)}${row.need === undefined || row.need === null ? '' : `/${show(row.need)}`} — ${show(row.label)} (work ${show(row.work)})`)
  if (row !== null && Array.isArray(row.actions)) lines.push(`actions: ${(row.actions as string[]).join(', ') || '(none)'}`)
  lines.push('')
  lines.push(`transitions (newest first, ${transitions.length})`)
  if (transitions.length === 0) lines.push('  (none)')
  for (const t of transitions) lines.push(`  ${shortTime(t.at)}  ${summaryOf('transition', 'core', t.entry_json)}`)
  lines.push('')
  lines.push(`attempts (newest first, ${attempts.length})`)
  if (attempts.length === 0) lines.push('  (none)')
  for (const a of attempts) lines.push(`  ${shortTime(a.at)}  ${summaryOf('attempt', a.layer, a.entry_json)}`)
  lines.push('')
  lines.push(`threads (${launches.length})`)
  if (launches.length === 0) lines.push('  (no launch: a hand thread, or a subject the bridge never started)')
  for (const l of launches) lines.push(`  ${l.thread_id}  ${l.kind}${l.branch === null ? '' : `  ${l.branch}`}`)
  lines.push('')
  lines.push(`automation (newest first, ${automation.length})`)
  if (automation.length === 0) lines.push('  (none)')
  for (const a of automation) lines.push(`  ${shortTime(a.at)}  ${a.rule} ${a.status}${a.key === null ? '' : ` key=${a.key}`}`)
  lines.push('')
  lines.push('remote shell')
  if (remoteShell.length === 0) lines.push('  (no remote environment configured)')
  for (const read of remoteShell) {
    if (read.problem !== null) {
      // #1351: the bridge's rows read this environment's last good threads, each marked stale, and derive no ending from them.
      lines.push(`  ${read.environment}  (not read: ${read.problem}; the bridge's rows read its last good threads, marked stale, and take no ending from them)`)
      if (holdsNothing.has(read.environment)) lines.push(`  ${read.environment}  (the bridge holds no last good read of ${read.environment})`)
    }
    for (const thread of read.threads) lines.push(`  ${read.environment}  ${thread.id}  status: ${thread.status} (${thread.lastGoodAt === undefined ? 'live read' : `last good read at ${thread.lastGoodAt}`})  latestRunId: ${thread.latestRunId ?? '(none)'}`)
  }
  if (remoteShell.length > 0 && remoteShell.every((read) => read.threads.length === 0)) lines.push('  (no remote thread names this subject)')
  lines.push('')
  lines.push('live')
  lines.push(`  page build: ${live ?? '(no answer)'}`)
  lines.push(`  develop:    ${head ?? '(git did not answer)'}`)
  io.out(`${lines.join('\n')}\n`)
  return 0
}
