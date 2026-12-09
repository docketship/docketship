// docketship#854. Wired as `docketship audit-daily (--digest <owner/repo#N> | --dry-run)`: step 3 of the 2026-10-24 run audit.
// Audits every registry entry with a GitHub tracker for the previous UTC day and posts one comment, a table per repo, on the digest issue.
// With `leakDenylistPeer` in the config, the comment also says whether this Mac's owner leak denylist matches that host's (#4725).
import { existsSync } from 'node:fs'
import { defaultAuditLoader, errorLine } from './audit-cli.js'
import { compareLeakDenylists } from '../../audit/leak-denylist-check.js'
import { defaultLedgerPath } from '../../audit/ledger-source.js'
import { computeMeasures, VERIFY_FRESH_MS, type AuditData } from '../../audit/measures.js'
import type { AuditWindow, Measure } from '../../audit/types.js'
import { loadConfig } from '../../config/config.js'
import { layoutFor } from '../../config/local-config.js'
import { defaultT3DbPath } from '../../t3/db.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'
import type { GitHubPort } from '../../ports/index.js'
import { parseGithubRepo } from '../../producer/picker/tracker.js'
import { readRegistry, type RegistryProject } from '../../config/registry.js'
import { classifyThreads, readLedgerState, readOpenThreads, type ThreadsReport } from '../../audit/threads-report.js'
import { ports } from '../../ports/index.js'
import { readVerifyRecord, verifyDirOf, type VerifyDailyRecord } from '../../verify/daily-record.js'
import { parseCommandArgs } from '../args.js'
import { HubUnreachableError, hubGet } from '../../github-writes/hub-get.js'
import { rowLogHubOf, type RowLogStoreIo } from '../../audit/row-log-source.js'
import { z } from 'zod'

export interface AuditDailyIo extends RowLogStoreIo {
  out(text: string): void
  err(text: string): void
  /** The data for one repo and window. Defaults to T3's database, picker.db and `gh`. */
  load?: (repo: string, window: AuditWindow) => Promise<AuditData>
  /** Posts `body` as a comment on the `owner/repo#N` digest issue and returns the comment's API URL (the form `gh api` reads). Defaults to `gh api`. */
  post?: (digest: string, body: string) => Promise<string>
  /** The registry entries to audit. Defaults to the registry file the config names. */
  registry?: RegistryProject[]
  /** The settle-invariant report (#1015). Defaults to the open threads in T3's database and the rows in picker.db. */
  threads?: (t3Db: string, ledgerDb: string) => ThreadsReport | Promise<ThreadsReport>
  /** The directory of `verify-daily` records (#951). Defaults to `verify-daily/` beside the config file. */
  verifyDir?: string
  /** The ssh host whose leak denylist the run compares with this Mac's (#4725). Defaults to `leakDenylistPeer` in the config file; a missing file reads as no peer. */
  denylistPeer?: (configPath: string) => string | undefined
  gh?: Pick<GitHubPort, 'run'>
  now?: Date
}

const USAGE = 'usage: docketship audit-daily (--digest <owner/repo#N> | --dry-run) [--config <path>] [--t3-db <path>] [--ledger-db <path>]\n'
const DIGEST = /^([\w.-]+\/[\w.-]+)#(\d+)$/
const DAY_MS = 24 * 60 * 60_000

/** The previous UTC day: midnight yesterday up to midnight today, so two runs on one day read the same numbers. */
function previousUtcDay(now: Date): AuditWindow {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  return { since: new Date(today - DAY_MS).toISOString(), until: new Date(today).toISOString() }
}

/** One repo's table: measure, value, target, and `over` in a last column that is empty when the measure is within target. */
function renderDigestTable(repo: string, window: AuditWindow, measures: readonly Measure[]): string {
  const cells = measures.map((m) => [m.label, m.value, m.target, m.over ? 'over' : ''])
  const widths = [0, 1, 2].map((col) => Math.max('measure'.length, ...cells.map((row) => row[col]!.length)))
  const line = (row: string[]): string => row.map((cell, col) => (col === 3 ? cell : cell.padEnd(widths[col]!))).join('  ').trimEnd()
  return [`${repo}  ${window.since.slice(0, 10)} to ${window.until.slice(0, 10)}`, '', line(['measure', 'value', 'target', '']), ...cells.map(line)].join('\n')
}

/** docketship#4171: one line per flux read-only journey of the last verify-daily run, with `pass` or `fail`. Null for a repo whose run had no `scripts/flux-ctl`. */
function renderJourneysSection(record: VerifyDailyRecord | null, now: Date): string | null {
  if (record === null || (record.journeys === undefined && record.journeysError === undefined)) return null
  if (now.getTime() - Date.parse(record.at) > VERIFY_FRESH_MS) return `read-only journeys on develop: unavailable (last verify-daily run ${record.at})`
  const head = `read-only journeys on develop (${record.head.slice(0, 7)}, ${record.at.slice(0, 16)}Z)`
  if (record.journeysError !== undefined) return [head, `journeys: fail (${record.journeysError})`].join('\n')
  const journeys = record.journeys ?? []
  const width = Math.max(0, ...journeys.map((j) => j.journey.length))
  return [head, ...journeys.map((j) => `${j.journey.padEnd(width)}  ${j.result}${j.detail === '' ? '' : `  ${j.detail}`}`)].join('\n')
}

/** The open-thread counts and every thread outside the invariant, for the digest body (#1015, #1031). */
function renderThreadsSection(report: ThreadsReport, limit = 20): string {
  const counts = (['working', 'waiting-on-person', 'typed-wait', 'tidy', 'hand', 'unknown', 'inconsistent'] as const)
    .filter((k) => report.counts[k] > 0)
    .map((k) => `${report.counts[k]} ${k}`)
  // #1307: `silent` is a counter beside the classes, so it is listed after them.
  if (report.counts.silent > 0) counts.push(`${report.counts.silent} silent`)
  const outside = report.verdicts.filter((v) => v.silent || !['working', 'waiting-on-person', 'typed-wait', 'tidy'].includes(v.klass))
  const lines = [`## Open threads`, '', counts.length === 0 ? 'none' : counts.join(', ')]
  if (outside.length > 0) {
    lines.push('', `outside the invariant (${outside.length}):`)
    for (const v of outside.slice(0, limit)) lines.push(`- ${v.silent ? `${v.klass} (silent)` : v.klass} ${v.subject ?? `(hand) ${v.threadId}`} — ${v.detail}`)
    if (outside.length > limit) lines.push(`- … and ${outside.length - limit} more`)
  }
  return lines.join('\n')
}

async function defaultThreadsReport(t3Db: string, ledgerDb: string, now: number, rowLog: RowLogStoreIo): Promise<ThreadsReport> {
  const ledger = await readLedgerState(ledgerDb, rowLog)
  return classifyThreads(readOpenThreads(t3Db), ledger.rowOf, ledger.subjectOf, now, ledger.nudgesOf)
}

const configuredPeer = (configPath: string): string | undefined => (existsSync(configPath) ? loadConfig(configPath).leakDenylistPeer : undefined)

/** #4725: the digest's leak-denylist section, or null with no peer set. Its findings and its failures leave the run's exit code alone. */
async function renderDenylistSection(peer: () => string | undefined): Promise<string | null> {
  let host: string | undefined
  try {
    host = peer()
  } catch (error) {
    return `## Leak denylists\n\nnot compared: the config cannot be read: ${errorLine(error)}`
  }
  return host === undefined ? null : `## Leak denylists\n\n${await compareLeakDenylists(host)}`
}

async function postWithGh(gh: Pick<GitHubPort, 'run'>, digest: string, body: string): Promise<string> {
  const [, repo, number] = DIGEST.exec(digest)!
  const url = (await gh.run(['api', `repos/${repo}/issues/${number}/comments`, '-f', `body=${body}`, '--jq', '.url'])).stdout
  return url.trim()
}

export async function runAuditDaily(argv: string[], io: AuditDailyIo): Promise<number> {
  const parsed = parseCommandArgs(
    argv,
    { options: { 't3-db': { type: 'string' }, 'ledger-db': { type: 'string' }, digest: { type: 'string' }, 'dry-run': { type: 'boolean' } } },
    io,
    USAGE,
  )
  if (parsed === undefined) return 1
  const { configPath, values } = parsed
  const t3Db = values['t3-db'] ?? defaultT3DbPath()
  const ledgerDb = values['ledger-db'] ?? defaultLedgerPath()
  const { digest } = values
  const dryRun = values['dry-run'] === true
  if ((digest === undefined) === !dryRun || (digest !== undefined && !DIGEST.test(digest))) {
    io.err(USAGE)
    return 1
  }
  const now = io.now ?? new Date(ports().clock.now())
  const window = previousUtcDay(now)
  const gh = io.gh ?? ghPort
  const verifyDir = io.verifyDir ?? verifyDirOf(configPath)
  const rowLogIo: RowLogStoreIo = { ...io, configPath }
  const load = io.load ?? defaultAuditLoader({ configPath, t3Db, ledgerDb, gh, now, err: io.err, rowLog: rowLogIo })

  // docketship#3881: the row log comes from the hub. A hub that does not answer posts one line and exits 0, so the digest issue shows the gap. A test that injects
  // both `load` and `threads` and no hub target reads no row log, so it never resolves a hub from the machine's env file.
  if (io.hub !== undefined || io.env !== undefined || io.load === undefined || io.threads === undefined) {
    const hub = rowLogHubOf(rowLogIo)
    if (hub !== null) {
      const fetcher: typeof fetch = io.fetch ?? ((url, init) => ports().env.fetch(url, init))
      let unreachable = false
      try {
        await hubGet(hub, '/api/system', z.object({}).passthrough(), fetcher)
      } catch (error) {
        // A hub that answers with an error is up: the row-log reads below report that error themselves.
        unreachable = error instanceof HubUnreachableError
      }
      if (unreachable) {
        const line = `hub unreachable since ${now.toISOString()}`
        if (dryRun) {
          io.out(`${line}\n`)
          return 0
        }
        try {
          io.out(`${await (io.post ?? ((d, b) => postWithGh(gh, d, b)))(digest!, line)}\n`)
          return 0
        } catch (postError) {
          io.err(`audit-daily: post digest: ${errorLine(postError)}\n`)
          return 1
        }
      }
    }
  }

  let projects: RegistryProject[]
  try {
    if (io.registry === undefined) {
      const config = loadConfig(configPath)
      projects = readRegistry(config.registryPath, undefined, layoutFor(config))
    } else {
      projects = io.registry
    }
  } catch (error) {
    io.err(`audit-daily: registry: ${errorLine(error)}\n`)
    return 1
  }

  const tables: string[] = []
  const notes: string[] = []
  const overNames: string[] = []
  let failed = false
  for (const project of projects) {
    const repo = parseGithubRepo(project.tracker ?? null)
    if (repo === null) {
      notes.push(`skipped: ${project.name} (no GitHub tracker)`)
      continue
    }
    try {
      const data = await load(repo, window)
      const record = readVerifyRecord(verifyDir, repo)
      const measures = computeMeasures({ repo, verifyDaily: record, ...data }, window, now)
      for (const m of measures) if (m.over) overNames.push(`${repo} ${m.id}`)
      const journeys = renderJourneysSection(record, now)
      tables.push(`\`\`\`\n${renderDigestTable(repo, window, measures)}${journeys === null ? '' : `\n\n${journeys}`}\n\`\`\``)
    } catch (error) {
      failed = true
      io.err(`audit-daily: ${repo}: ${errorLine(error)}\n`)
      notes.push(`${repo}: audit failed: ${errorLine(error)}`)
    }
  }
  const head = overNames.length === 0 ? '0 measures over target' : `${overNames.length} measures over target: ${overNames.join(', ')}`
  // #4187: a failed open-threads report names its step on stderr and in the notes, and the digest still posts.
  let threads: string | null = null
  try {
    threads = renderThreadsSection(await (io.threads === undefined ? defaultThreadsReport(t3Db, ledgerDb, now.getTime(), rowLogIo) : io.threads(t3Db, ledgerDb)))
  } catch (error) {
    failed = true
    io.err(`audit-daily: open threads: ${errorLine(error)}\n`)
    notes.push(`open threads: failed: ${errorLine(error)}`)
  }
  const denylists = await renderDenylistSection(() => (io.denylistPeer ?? configuredPeer)(configPath))
  const body = [head, ...tables, ...(threads === null ? [] : [threads]), ...(denylists === null ? [] : [denylists]), ...(notes.length === 0 ? [] : [notes.join('\n')])].join('\n\n')

  if (dryRun) {
    io.out(`${body}\n`)
    return failed ? 1 : 0
  }
  try {
    const url = await (io.post ?? ((d, b) => postWithGh(gh, d, b)))(digest!, body)
    io.out(`${url}\n`)
  } catch (error) {
    io.err(`audit-daily: post digest: ${errorLine(error)}\n`)
    return 1
  }
  return failed ? 1 : 0
}

export function auditDailyMain(argv: string[]): Promise<number> {
  return runAuditDaily(argv, { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) })
}
