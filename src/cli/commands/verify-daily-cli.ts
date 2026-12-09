// docketship#951, #3292. Wired as `docketship verify-daily [<owner/repo>] [--dry-run] [--epic <N>]`: drives every feature of the repo's map on the develop head,
// prints one `<feature>: <verdict> (<detail>)` line per feature, files one issue per regressed feature (never a second while the first is open) and
// records the run for the audit-daily digest (#900). With no `<owner/repo>` it drives every registry entry that tracks a GitHub repo, one after another,
// and prefixes each line with its repo. The run is local; it adds no GitHub Actions minutes.
import { errorLine } from './audit-cli.js'
import { loadConfig } from '../../config/config.js'
import { layoutFor } from '../../config/local-config.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'
import { parseGithubRepo } from '../../producer/picker/tracker.js'
import { readRegistry, type RegistryProject } from '../../config/registry.js'
import type { DriveSnapshot } from '../../sandbox/drive-snapshot.js'
import { ports, type GitHubPort } from '../../ports/index.js'
import { classifyFeatures, regressionBody, regressionMarker, regressionTitle, type FeatureFile, type FeatureResult, type MapSource } from '../../verify/daily.js'
import { MissingBranchError, observeDevelopHead } from '../../verify/daily-observe.js'
import { journeyFields, verifyDirOf, writeVerifyRecord } from '../../verify/daily-record.js'
import { FLUX_JOURNEY_ENV_KEYS, journeyLine, journeysErrorLine, type FluxJourneyRun } from '../../verify/flux-journeys.js'
import { envFromFile } from '../../model-select/env-file.js'
import { dirname, join } from 'node:path'
import { aliasSubject } from '../../core/repo-alias.js'
import { parseCommandArgs } from '../args.js'
import { VERIFY_REGRESSIONS_EPIC } from '../../github-writes/story-epics.js'
import { ensureEpic, fileStory } from '../../github-writes/story-file.js'

/** What one pass saw on the develop head: the feature files, the actions and subcommands the code has, and one read of the sandbox page. */
export interface DailyObservation {
  /** The develop commit that was driven. */
  head: string
  features: FeatureFile[]
  source: MapSource
  snapshot: DriveSnapshot | { error: string }
  /** docketship#4171: flux's read-only journeys on the develop head. Absent when the checkout has no `scripts/flux-ctl`. */
  journeys?: FluxJourneyRun
  /** docketship#4172: the checkout has neither the picker's `ACTION_SPEC` nor `scripts/flux-ctl`, so there is nothing to drive. */
  noFeatureMap?: true
}

interface VerifyDailyIo {
  out(text: string): void
  err(text: string): void
  now?: Date
  /** The registry entries. Defaults to the registry file the config names. */
  registry?: RegistryProject[]
  /** The directory the run is recorded in. Defaults to `verify-daily/` beside the config file. */
  recordDir?: string
  /** The env file that may hold `FLUX_JOURNEY_EMAIL` and `FLUX_JOURNEY_PASSWORD`. Defaults to `env` beside the config file. */
  envFile?: string
  /** Drives the develop head of `project`. Defaults to a scratch worktree of `origin/develop` built and driven in the sandbox. */
  observe?: (project: RegistryProject, repo: string, log: (line: string) => void, ref?: string, env?: NodeJS.ProcessEnv) => Promise<DailyObservation>
  gh?: Pick<GitHubPort, 'run'>
}

const USAGE = 'usage: docketship verify-daily [<owner/repo>] [--dry-run] [--epic <N>] [--ref <git ref>] [--config <path>] [--record-dir <dir>]\n'
const LABEL = 'verify-daily'

interface Resolved {
  project: RegistryProject
  repo: string
  note?: string
}

/** The registry entry that tracks `wanted` exactly, else the one entry whose repository name matches (the owner in a story can be an old one). */
function resolveProject(projects: readonly RegistryProject[], asked: string): Resolved | null {
  // docketship#3339: the launchd job keeps the slug it was installed with; a configured rename points it at the registry's renamed entry.
  const wanted = aliasSubject(asked)
  const tracked = trackedProjects(projects)
  const exact = tracked.find((t) => t.repo.toLowerCase() === wanted.toLowerCase())
  if (exact !== undefined) return exact
  const byName = tracked.filter((t) => t.repo.split('/')[1]?.toLowerCase() === wanted.split('/')[1]?.toLowerCase())
  const only = byName.length === 1 ? byName[0] : undefined
  return only === undefined ? null : { ...only, note: `${wanted} resolved to ${only.repo}` }
}

/** Files the regression's issue unless an open issue already carries the feature's marker. Returns the issue number and whether this call filed it. */
async function fileRegression(gh: Pick<GitHubPort, 'run'>, repo: string, result: FeatureResult, observation: DailyObservation, epic: number | undefined, now: Date): Promise<{ number: number; filed: boolean }> {
  const open = JSON.parse((await gh.run(['issue', 'list', '--repo', repo, '--label', LABEL, '--state', 'open', '--limit', '200', '--json', 'number,body'], { repo })).stdout) as Array<{ number: number; body: string }>
  const existing = open.find((issue) => (issue.body ?? '').includes(regressionMarker(result.feature)))
  if (existing !== undefined) return { number: existing.number, filed: false }
  // #4312: the regression files through `fileStory`: under `--epic` when the run names one, else under the verify regressions epic.
  const parent = epic ?? (await ensureEpic(gh, repo, VERIFY_REGRESSIONS_EPIC, { repo }))
  const { number } = await fileStory(gh, { repo, parent, title: regressionTitle(result, observation.head), body: regressionBody(result, observation.head), labels: [LABEL] }, now, { repo })
  return { number, filed: true }
}

interface RepoRun {
  resolved: Resolved
  /** Prefixed to each result line when the run covers every registry repo. */
  prefix: string
  dryRun: boolean
  epic: number | undefined
  ref: string | undefined
  recordDir: string | undefined
  configPath: string | undefined
}

/** The bridge's environment, plus the two flux journey variables from the env file when the process has none. No other key of the file reaches `scripts/flux-ctl`. */
function journeyEnv(envFile: string): NodeJS.ProcessEnv {
  const base = ports().env.all()
  const fromFile = envFromFile({}, envFile)
  const overlay = FLUX_JOURNEY_ENV_KEYS.filter((key) => (base[key] ?? '') === '' && (fromFile[key] ?? '') !== '').map((key) => [key, fromFile[key]])
  return { ...base, ...Object.fromEntries(overlay) }
}

/** Drives one repo, prints its lines, files its regressions and records the run. Returns the exit code: 0, or 1 when the drive or the filing failed. */
async function verifyRepo(run: RepoRun, io: VerifyDailyIo): Promise<number> {
  const { resolved } = run
  if (resolved.note !== undefined) io.err(`${resolved.note}\n`)
  let observation: DailyObservation
  try {
    observation = await (io.observe ?? observeDevelopHead)(resolved.project, resolved.repo, (line) => io.err(`${line}\n`), run.ref, journeyEnv(io.envFile ?? join(dirname(verifyDirOf(run.configPath)), 'env')))
  } catch (error) {
    // docketship#4285: a repo with no develop branch has nothing to check; every other failure still ends the run in 1.
    if (error instanceof MissingBranchError) {
      io.out(`${resolved.repo} has no ${error.branch} branch\n`)
      return 0
    }
    io.err(`verify-daily could not drive ${resolved.repo}: ${errorLine(error)}\n`)
    return 1
  }
  const results = classifyFeatures(observation)
  if (observation.noFeatureMap === true) io.out(`${run.prefix === '' ? `${resolved.repo} ` : run.prefix}has no feature map\n`)
  for (const r of results) io.out(`${run.prefix}${r.feature}: ${r.verdict} (${r.detail})\n`)
  const flux = observation.journeys
  if (flux !== undefined) for (const line of 'error' in flux ? [journeysErrorLine(flux.error)] : flux.journeys.map(journeyLine)) io.out(`${run.prefix}${line}\n`)
  if (run.dryRun) return 0

  const gh = io.gh ?? ghPort
  const regressions = results.filter((r) => r.verdict === 'regression')
  try {
    if (regressions.length > 0) await gh.run(['label', 'create', LABEL, '--repo', resolved.repo, '--description', 'A feature fails its verify-daily journey on develop', '--force'], { repo: resolved.repo })
    for (const r of regressions) {
      const issue = await fileRegression(gh, resolved.repo, r, observation, run.epic, io.now ?? new Date(ports().clock.now()))
      io.out(`${run.prefix}${issue.filed ? 'filed' : 'open'} #${issue.number} for ${r.feature}\n`)
    }
  } catch (error) {
    io.err(`verify-daily could not file its regressions of ${resolved.repo}: ${errorLine(error)}\n`)
    return 1
  }
  const at = (io.now ?? new Date(ports().clock.now())).toISOString()
  writeVerifyRecord(run.recordDir ?? io.recordDir ?? verifyDirOf(run.configPath), { repo: resolved.repo, at, head: observation.head, results, ...journeyFields(observation.journeys) })
  return 0
}

/** Every registry entry that tracks a GitHub repo, in registry order. */
function trackedProjects(projects: readonly RegistryProject[]): Resolved[] {
  return projects.flatMap((project) => {
    const repo = parseGithubRepo(project.tracker ?? null)
    return repo === null ? [] : [{ project, repo }]
  })
}

export async function runVerifyDaily(argv: string[], io: VerifyDailyIo): Promise<number> {
  const parsed = parseCommandArgs(
    argv,
    { options: { 'record-dir': { type: 'string' }, ref: { type: 'string' }, epic: { type: 'string' }, 'dry-run': { type: 'boolean' } }, allowPositionals: true },
    io,
    USAGE,
  )
  if (parsed === undefined) return 1
  const { configPath, positionals: operands, values } = parsed
  const { ref } = values
  const epic = values.epic === undefined ? undefined : Number(values.epic.replace(/^#/, ''))
  const bad = epic !== undefined && (!Number.isInteger(epic) || epic < 1)
  const wanted = operands[0]
  // `--epic` and `--ref` name one repo's issue and checkout, so they need the operand that names the repo.
  if (bad || operands.length > 1 || (wanted === undefined && (epic !== undefined || ref !== undefined)) || (wanted !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(wanted))) {
    io.err(USAGE)
    return 1
  }
  const base = { dryRun: values['dry-run'] === true, epic, ref, recordDir: values['record-dir'], configPath }

  let projects: RegistryProject[]
  try {
    if (io.registry === undefined) {
      const config = loadConfig(configPath)
      projects = readRegistry(config.registryPath, undefined, layoutFor(config))
    } else {
      projects = io.registry
    }
  } catch (error) {
    io.err(`${errorLine(error)}\n`)
    return 1
  }
  if (wanted !== undefined) {
    const resolved = resolveProject(projects, wanted)
    if (resolved === null) {
      io.err(`no registry entry tracks ${wanted}\n`)
      return 1
    }
    return verifyRepo({ ...base, resolved, prefix: '' }, io)
  }
  const all = trackedProjects(projects)
  if (all.length === 0) {
    io.err('no registry entry tracks a GitHub repo\n')
    return 1
  }
  let code = 0
  for (const resolved of all) code = Math.max(code, await verifyRepo({ ...base, resolved, prefix: `${resolved.repo} ` }, io))
  return code
}

export function verifyDailyMain(argv: string[]): Promise<number> {
  return runVerifyDaily(argv, { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) })
}
