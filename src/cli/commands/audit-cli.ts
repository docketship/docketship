// docketship#824. Wired as `docketship audit <owner/repo> --since <date> [--until <date>]`: prints the stop measures of the 2026-10-24 run audit
// (the run audit report, "Audit path"), one table per repo and window, each with its target.
import { readLabelledIssues, readMergedPrs, readOpenPrs } from '../../audit/github-source.js'
import { defaultLedgerPath, readLedgerFailures } from '../../audit/ledger-source.js'
import type { RowLogStoreIo } from '../../audit/row-log-source.js'
import { computeMeasures, cutAt, type AuditData } from '../../audit/measures.js'
import { renderAudit } from '../../audit/render.js'
import { auditThreadsMain } from '../../audit/threads-report.js'
import { readRepoThreads } from '../../audit/t3-source.js'
import type { AuditWindow } from '../../audit/types.js'
import { loadConfig } from '../../config/config.js'
import { DEFAULT_REPO_POLICY, type CheckTiers, type MergeFreeze, type RepoPolicy } from '../../core/model.js'
import { layoutFor } from '../../config/local-config.js'
import { EMPTY_DEFAULT_CONFIG, loadDefaultConfig } from '../../policy/default-config.js'
import { POLICY_KEYS } from '../../policy/keys.js'
import { readRepoFile } from '../../policy/repo-file.js'
import { resolvePolicy } from '../../policy/resolver.js'
import { resolveShowFields } from './policy-cli.js'
import { defaultT3DbPath } from '../../t3/db.js'
import { readMergeLaneRecords } from '../../audit/merge-lane-source.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'
import type { GitHubPort } from '../../ports/index.js'
import { parseGithubRepo } from '../../producer/picker/tracker.js'
import { readRegistry } from '../../config/registry.js'
import { ports } from '../../ports/index.js'

import { errorMessage } from '../../util/errors.js'
import { parseCommandArgs } from '../args.js'
export interface AuditIo {
  out(text: string): void
  err(text: string): void
  /** The data for one repo and window. Defaults to T3's database, picker.db and `gh`. */
  load?: (repo: string, window: AuditWindow) => Promise<AuditData>
  gh?: Pick<GitHubPort, 'run'>
  now?: Date
  /** #3881: how the row log is read (the hub, else `state.db`). */
  rowLog?: RowLogStoreIo
}

const USAGE = 'usage: docketship audit <owner/repo> --since YYYY-MM-DD [--until YYYY-MM-DD] [--as-of <ISO instant>] [--config <path>] [--t3-db <path>] [--ledger-db <path>] [--external-hold-check <name>]...\n'
const DAY = /^\d{4}-\d{2}-\d{2}$/

/** The repo's story-scope policy from the registry entry and its committed override file, as `docketship policy --scope story` resolves it. */
async function repoPolicy(repo: string, configPath: string, gh: Pick<GitHubPort, 'run'>, now: Date): Promise<RepoPolicy> {
  const config = loadConfig(configPath)
  const defaults = config.defaultConfigPath === undefined ? EMPTY_DEFAULT_CONFIG : loadDefaultConfig(config.defaultConfigPath)
  const entry = readRegistry(config.registryPath, undefined, layoutFor(config)).find((project) => project.name === repo || parseGithubRepo(project.tracker ?? null) === repo)
  const override = entry === undefined ? {} : Object.fromEntries(POLICY_KEYS.flatMap((key) => (entry[key] === undefined ? [] : [[key, entry[key]]])))
  const file = await readRepoFile(repo, null, gh, now.getTime())
  const keys = resolvePolicy(defaults, override, file?.policy ?? null)
  const hold = (keys.merge_hold.value ?? {}) as { hold?: string[]; hold_paths?: string[]; labels?: string[] }
  return {
    ...DEFAULT_REPO_POLICY,
    autoMerge: keys.auto_merge.value === true,
    risk: resolveShowFields(keys, 'story').risk as RepoPolicy['risk'],
    mergeHold: { hold: [...(hold.hold ?? [])], holdPaths: [...(hold.hold_paths ?? [])], labels: [...(hold.labels ?? [])] },
    // docketship#4341: the windows `prMeasures` hands `laneHoldOf`; without them a frozen repo's green PRs read as unmerged.
    mergeFreeze: (keys.merge_freeze.value ?? []) as MergeFreeze[],
    ...(keys.checks.value === undefined || keys.checks.value === null ? {} : { checks: keys.checks.value as CheckTiers }),
  }
}

export const errorLine = (error: unknown): string => errorMessage(error).split('\n')[0]!.slice(0, 120)

export interface AuditLoaderConfig {
  configPath: string
  t3Db: string
  ledgerDb: string
  gh: Pick<GitHubPort, 'run'>
  now: Date
  err(text: string): void
  /** #3881: how the row log is read (the hub, else `state.db`). */
  rowLog?: RowLogStoreIo
}

/** Reads one repo's audit data for a window from T3's database, picker.db and `gh`; each step prints its timing to stderr. */
export function defaultAuditLoader(c: AuditLoaderConfig): (repo: string, window: AuditWindow) => Promise<AuditData> {
  return async (r, w) => {
    const timed = async <T>(step: string, read: () => Promise<T> | T): Promise<T> => {
      const started = ports().clock.now()
      try {
        return await read()
      } finally {
        c.err(`audit: ${step} ${((ports().clock.now() - started) / 1000).toFixed(1)}s\n`)
      }
    }
    const threads = await timed('T3 threads', () => readRepoThreads(r, w, c.t3Db))
    const ledger = await timed('ledger', () => readLedgerFailures(r, w, c.ledgerDb, { configPath: c.configPath, ...c.rowLog }))
    const policy = await timed('policy', () => repoPolicy(r, c.configPath, c.gh, c.now))
    // A `gh` failure leaves the PR and label measures unavailable; the thread and ledger measures still print.
    const prs = await timed('open PRs', () => readOpenPrs(r, c.gh)).then((value) => ({ prs: value }), (error: unknown) => ({ prsError: errorLine(error) }))
    const issues = await timed('labelled issues', () => readLabelledIssues(r, c.gh)).then((value) => ({ issues: value }), (error: unknown) => ({ issuesError: errorLine(error) }))
    const merged = await timed('merged PRs', () => readMergedPrs(r, w, c.gh)).then((value) => ({ merged: value }), (error: unknown) => ({ mergedError: errorLine(error) }))
    // docketship#4197: the hub's pause switches. A hub that does not answer fails the audit here, as the ledger read from the same hub does.
    const automation = await timed('merge lane', () => readMergeLaneRecords({ configPath: c.configPath, ...c.rowLog }))
    return { threads, ledger, policy, repo: r, prs: [], issues: [], automation, ...prs, ...issues, ...merged }
  }
}

export async function runAudit(argv: string[], io: AuditIo): Promise<number> {
  // #1015: `audit --threads` is the settle-invariant report, not the per-repo question audit.
  if (argv.includes('--threads')) return auditThreadsMain(argv, io)
  const parsed = parseCommandArgs(
    argv,
    {
      options: {
        't3-db': { type: 'string' },
        'ledger-db': { type: 'string' },
        since: { type: 'string' },
        until: { type: 'string' },
        'as-of': { type: 'string' },
        'external-hold-check': { type: 'string', multiple: true },
      },
      allowPositionals: true,
    },
    io,
    USAGE,
  )
  if (parsed === undefined) return 1
  const { configPath, positionals: rest, values } = parsed
  const t3Db = values['t3-db'] ?? defaultT3DbPath()
  const ledgerDb = values['ledger-db'] ?? defaultLedgerPath()
  const { since, until, 'as-of': asOf } = values
  const externalHolds = values['external-hold-check'] ?? []
  const now = asOf !== undefined && !Number.isNaN(Date.parse(asOf)) ? new Date(asOf) : (io.now ?? new Date(ports().clock.now()))
  const [repo, ...extra] = rest
  if (repo === undefined || extra.length > 0 || since === undefined || !DAY.test(since) || (until !== undefined && !DAY.test(until)) || (asOf !== undefined && Number.isNaN(Date.parse(asOf)))) {
    io.err(USAGE)
    return 1
  }
  const window: AuditWindow = { since: `${since}T00:00:00.000Z`, until: until === undefined ? now.toISOString() : `${until}T00:00:00.000Z` }
  const gh = io.gh ?? ghPort
  const load = io.load ?? defaultAuditLoader({ configPath, t3Db, ledgerDb, gh, now, err: io.err, ...(io.rowLog === undefined ? {} : { rowLog: io.rowLog }) })
  try {
    const data = await load(repo, window)
    io.out(`${renderAudit(repo, window, computeMeasures(asOf === undefined ? { repo, ...data } : cutAt({ repo, ...data }, now.toISOString()), window, now, externalHolds.length === 0 ? {} : { externalHoldChecks: externalHolds }))}\n`)
    return 0
  } catch (error) {
    io.err(`${errorMessage(error)}\n`)
    return 1
  }
}

export function auditMain(argv: string[]): Promise<number> {
  return runAudit(argv, { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) })
}
