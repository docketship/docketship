// #1119: `docketship doctor` verifies every registry tracker with the token the reader uses.
//
// A repo transfer is invisible to a check run as the login: `gh` follows GitHub's REST redirect and reports the
// canonical name, while the App installation token cannot resolve the old owner at all. So the check must name the
// repo argument (which makes `ghPort` pick the App token) and follow the redirect itself.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../../config/config.js'
import { writeJson } from '../../state/json-file.js'
import { layoutFor } from '../../config/local-config.js'
import { withAppReads } from '../../../packages/hub/src/github-read/gh-app-reads.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'
import type { GitHubPort } from '../../ports/index.js'
import { createLabel, missingLabels } from '../../github-writes/ensure-labels.js'
import { parseGithubRepo } from '../../producer/picker/tracker.js'
import { readRegistry } from '../../config/registry.js'
import { EMPTY_DEFAULT_CONFIG, loadDefaultConfig, type DefaultConfig } from '../../policy/default-config.js'
import { POLICY_KEYS } from '../../policy/keys.js'
import { readRepoFile } from '../../policy/repo-file.js'
import { resolvePolicy } from '../../policy/resolver.js'
import { NO_RELAY_NOTICE } from '../../onboard/relay-notice.js'
import { nodeSatisfies, type DoctorPasses, type DoctorProbes, type LeakTarget, type PassOutcome, type RegistryOutcome } from '../../readiness/probes.js'
import { resultLines, runReadiness, type ReadinessContext } from '../../readiness/checks.js'
import { ports } from '../../ports/index.js'
import { leakProbe, liveMachineProbes, repoTokenProbe, stateUrlFromEnv, withConfig } from '../../readiness/live.js'
import { openHubStore } from '../../adapters/hub-store.js'
import { hubStorePathIn } from '../../../packages/hub/src/repo-rename.js'
import { checkRepoToken } from './doctor-repo-token.js'
import { checkLeak } from './doctor-leak.js'
import { checkAliases, checkMirror, readRepo, type DoctorHub } from './doctor-readiness.js'
import { errorMessage } from '../../util/errors.js'
import { parseCommandArgs } from '../args.js'
import { srcRootUrl } from '../../util/src-root-url.js'

/** Where this module's paths resolve from: its old `src/` root file in source, the bundle chunk once built (`src/util/src-root-url.ts`). */
const SRC_ROOT_URL = srcRootUrl(import.meta.url, 2)
const USAGE = 'usage: docketship doctor [--registry <path>] [--config <path>] [--write] [--json] | docketship doctor --offline\n'

export interface DoctorIo {
  out(text: string): void
  err(text: string): void
  /** The `gh` runner; defaults to the async runner with the App installation token for a named repo. */
  gh?: Pick<GitHubPort, 'run'>
  /** Writes the corrected registry. Defaults to `writeJson` (temp + rename). */
  write?: (path: string, value: unknown) => void
  /** Reads the registry file. Defaults to `readFileSync`. */
  read?: (path: string) => string
  /** `--offline`: the directory holding the installed package.json. Defaults to the parent of the running entry file. */
  packageRoot?: string
  /** `--offline`: the running Node's version, such as `24.1.0`. Defaults to `process.versions.node`. */
  nodeVersion?: string
  /** #3307: the machine checks' probes (Node, Tailscale, T3, Claude Code, `gh`, config). Absent: the machine checks do not run; `doctorMain` passes the real ones. */
  machine?: DoctorProbes
  /** docketship#137: the hub store at `<stateDir>/hub.sqlite`. Absent: the mirror check does not run; `doctorMain` passes the real one, and the check skips a machine with no hub store file. */
  hub?: DoctorHub
  /** DOCKETSHIP_STATE_URL, the store `setup` names in the env file; `stateStore.url` in the config beats it. `doctorMain` passes the real one. */
  stateUrl?: string
}

const errorLine = (error: unknown): string => errorMessage(error)

/** One registry entry's check: `ok`, a stale tracker that resolved to `full`, or the error a read threw. */
interface Check {
  project: string
  repo: string
  full: string | null
  archived: boolean
  error: string | null
}

/** The directory a `files` entry must leave behind: `launchd/*.template` needs `launchd`, `hooks/` needs `hooks`. Null for a `!` exclusion. */
function filesEntryPath(entry: string): string | null {
  if (entry.startsWith('!')) return null
  return entry.includes('*') ? dirname(entry) : entry.replace(/\/$/, '')
}

/**
 * #3310: `doctor --offline` reads the installed package.json and checks the running Node against `engines.node` and that every
 * `files` entry exists beside it. It reads no config, makes no `gh` call and needs no network, so a fresh home passes.
 */
function runOffline(io: DoctorIo): number {
  const root = io.packageRoot ?? fileURLToPath(new URL('../', SRC_ROOT_URL))
  let manifest: { files?: string[]; engines?: { node?: string } }
  try {
    manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as typeof manifest
  } catch (error) {
    io.err(`cannot read ${join(root, 'package.json')}: ${errorLine(error)}\n`)
    return 1
  }
  let failed = 0
  const node = io.nodeVersion ?? process.versions.node
  const range = manifest.engines?.node
  if (range !== undefined && !nodeSatisfies(node, range)) {
    failed += 1
    io.out(`node ${node} is older than ${range}`)
  } else {
    io.out(`ok node ${node}`)
  }
  const wanted = (manifest.files ?? []).map(filesEntryPath).filter((p): p is string => p !== null)
  const missing = wanted.filter((p) => !existsSync(join(root, p)))
  for (const path of missing) io.out(`missing ${path}`)
  failed += missing.length
  if (missing.length === 0) io.out(`ok files ${wanted.length} of ${wanted.length}`)
  return failed === 0 ? 0 : 1
}

/**
 * Checks every `github owner/repo` tracker in the registry, following GitHub's redirect. `--write` rewrites a stale
 * tracker to the canonical `full_name`. Exit 0 when every tracker resolves and matches (or was fixed), 1 otherwise.
 */
export async function runDoctor(argv: string[], io: DoctorIo): Promise<number> {
  const parsed = parseCommandArgs(argv, { options: { registry: { type: 'string' }, write: { type: 'boolean' }, offline: { type: 'boolean' }, json: { type: 'boolean' } } }, io, USAGE)
  if (parsed === undefined) return 1
  const json = parsed.values.json === true
  if (json && parsed.values.offline === true) {
    io.err(USAGE)
    return 1
  }
  const code = parsed.values.offline === true ? runOffline(io) : await runChecks(parsed.configPath, parsed.values.registry, parsed.values.write === true, json, io)
  if (!json) io.out(HEALTH_HINT)
  return code
}

/** docketship#5125: the last line of every doctor run. The doctor checks the install and its config; `docketship health` reads the store, the relay, the hub and the machines as they are now. */
const HEALTH_HINT = 'run docketship health for live checks'

async function runChecks(configPath: string, registry: string | undefined, write: boolean, json: boolean, io: DoctorIo): Promise<number> {
  let registryPath = registry

  // The config names the registry and the local layout that resolves an entry's `dir` from its name; `--registry` still
  // reads the layout when a config exists, and a test with no config writes `dir` into its fixture instead.
  let layout: ReturnType<typeof layoutFor> | undefined
  let defaultConfigPath: string | undefined
  let noRelay = false
  let aliases: Array<{ from: string; to: string }> = []
  let stateDir: string | undefined
  let machine = io.machine
  let configError: string | null = null
  try {
    const config = loadConfig(configPath)
    noRelay = config.relay === undefined
    if (machine !== undefined) machine = withConfig(machine, config, io.stateUrl)
    registryPath ??= config.registryPath
    aliases = config.repoAliases ?? []
    stateDir = config.stateDir
    layout = layoutFor(config)
    defaultConfigPath = config.defaultConfigPath
  } catch (error) {
    if (registryPath === undefined) configError = errorLine(error)
  }

  // docketship#133: the registry pass is one check of the readiness list. It keeps the per-tracker results here for the `--write` step below.
  const gh = withAppReads(io.gh ?? ghPort)
  const checks: Check[] = []
  let raw = ''
  let registryProblem: string | null = null
  let tokenRepo: string | undefined
  let registered: ReturnType<typeof readRegistry> = []
  let labelFailures = 0
  const registryPass = async (): Promise<RegistryOutcome> => {
    const stopped = (problem: string): RegistryOutcome => {
      registryProblem = problem
      return { lines: [], stale: 0, unreadable: 0, archived: 0, problem }
    }
    if (registryPath === undefined) return stopped('no registry configured: set registryPath in the config or pass --registry <path>')
    let projects: ReturnType<typeof readRegistry>
    try {
      raw = (io.read ?? ((path) => readFileSync(path, 'utf8')))(registryPath)
      projects = readRegistry(registryPath, undefined, layout)
    } catch (error) {
      return stopped(errorLine(error))
    }
    for (const project of projects) {
      const repo = parseGithubRepo(project.tracker ?? null)
      if (repo === null) continue
      try {
        // REST follows a transfer redirect and `full_name` carries the canonical owner; a GraphQL read cannot.
        const { full, archived } = await readRepo(gh, repo)
        checks.push({ project: project.name, repo, full, archived, error: null })
      } catch (error) {
        checks.push({ project: project.name, repo, full: null, archived: false, error: errorLine(error) })
      }
    }
    registered = projects
    // #135: one registered GitHub repo is enough to exercise the hub's token route with each credential kind.
    tokenRepo = projects.map((project) => parseGithubRepo(project.tracker ?? null)).find((repo): repo is string => repo !== null)
    const exceeding = await readExceedingCeiling(projects, defaultConfigPath, gh)
    const lines: string[] = []
    let stale = 0
    let unreadable = 0
    let archived = 0
    for (const check of checks) {
      if (check.error !== null) {
        unreadable += 1
        lines.push(`unreadable ${check.repo}: ${check.error}`)
      } else if (check.full !== null && check.full.toLowerCase() !== check.repo.toLowerCase()) {
        stale += 1
        lines.push(`stale ${check.repo} -> ${check.full}`)
      } else if (check.archived) {
        archived += 1
        lines.push(`archived ${check.repo}`)
      } else {
        lines.push(`ok ${check.repo}`)
      }
    }
    return { lines: [...lines, ...exceeding], stale, unreadable, archived, problem: null }
  }

  // docketship#135, #137: the passes that follow the registry pass; each reads what it needs from the variables the registry pass and the config set above.
  const passes: DoctorPasses = {
    repoToken: async (): Promise<PassOutcome | null> => {
      if (machine?.repoToken === undefined || tokenRepo === undefined) return null
      const lines: string[] = []
      const failed = await checkRepoToken(machine.repoToken, tokenRepo, (line) => lines.push(line))
      return { lines, failed, fix: 'the fix is on each failing line above' }
    },
    aliases: async (): Promise<PassOutcome> => {
      const lines = await checkAliases(gh, aliases)
      return { lines, failed: lines.length, fix: 'point each alias at a live repo, or remove it from repoAliases in the config' }
    },
    mirror: async (): Promise<PassOutcome | null> => {
      const hubPath = stateDir === undefined ? undefined : hubStorePathIn(stateDir)
      if (io.hub === undefined || hubPath === undefined || !io.hub.exists(hubPath)) return null
      const hub = io.hub.open(hubPath, { readOnly: !write })
      try {
        const report = await checkMirror(gh, hub, checks.filter((check) => check.error === null).map((check) => check.repo), write)
        return { lines: report.lines, failed: report.remaining, fix: 'run `docketship doctor --write` to mark those rows deleted in the hub store' }
      } finally {
        hub.close()
      }
    },
    labels: async (): Promise<PassOutcome> => {
      const outcome = await checkLabels(checks, write, gh)
      labelFailures = outcome.failed
      return outcome
    },
    leak: async (): Promise<PassOutcome | null> => (machine?.leak === undefined ? null : checkLeak(machine.leak, await leakTargets(registered, gh))),
  }
  const context: ReadinessContext = { ...(machine === undefined ? {} : { machine }), ...(configError === null ? { registry: registryPass, passes } : {}) }
  const report = await runReadiness(context, () => new Date(ports().clock.now()))
  if (json) io.out(JSON.stringify(report))
  else for (const id of Object.keys(report.results) as Array<keyof typeof report.results>) for (const line of resultLines(report.results[id])) io.out(line)
  const machineFailures = Object.entries(report.results).filter(([id, result]) => id !== 'registry' && result.status === 'fail').length

  if (configError !== null) {
    io.err(`${configError}\n`)
    return 1
  }
  if (registryProblem !== null) {
    // The pass stopped before any tracker was read: no registry configured, or the file did not read.
    io.err(`${registryProblem}\n`)
    return 1
  }
  let stale = checks.filter((c) => c.error === null && c.full !== null && c.full.toLowerCase() !== c.repo.toLowerCase()).length
  const unreadable = checks.filter((c) => c.error !== null).length
  const archived = checks.filter((c) => c.error === null && c.archived).length

  if (write && stale > 0) {
    try {
      const data = JSON.parse(raw) as unknown
      if (!Array.isArray(data)) throw new TypeError(`${registryPath}: expected a JSON array`)
      const canonical = new Map(checks.filter((c) => c.full !== null && c.full.toLowerCase() !== c.repo.toLowerCase()).map((c) => [c.repo, c.full!]))
      for (const entry of data) {
        if (typeof entry !== 'object' || entry === null) continue
        const tracker = (entry as Record<string, unknown>).tracker
        const repo = typeof tracker === 'string' ? parseGithubRepo(tracker) : null
        if (repo === null) continue
        const full = canonical.get(repo)
        if (full !== undefined) (entry as Record<string, unknown>).tracker = `github ${full}`
      }
      ;(io.write ?? writeJson)(registryPath!, data)
      io.out(`wrote ${stale} tracker${stale === 1 ? '' : 's'} to ${registryPath}`)
    } catch (error) {
      io.err(`${errorLine(error)}\n`)
      return 1
    }
    stale = 0
  } else if (stale > 0) {
    io.err(`${stale} stale tracker${stale === 1 ? '' : 's'}; rerun with --write to update the registry`)
  }

  if (labelFailures > 0 && !write) io.err(`${labelFailures} repo${labelFailures === 1 ? '' : 's'} missing docketship labels; rerun with --write to create them`)

  if (noRelay && !json) io.out(NO_RELAY_NOTICE)

  return stale === 0 && unreadable === 0 && archived === 0 && machineFailures === 0 ? 0 : 1
}

/**
 * docketship#136: the labels docketship reads or writes (`src/core/docketship-labels.ts`) that a resolved tracker lacks. One `missing-labels <repo>: <names>` line per repo; with
 * `--write`, each is created with the list's colour and description. `failed` counts the repos still missing a label or unreadable, so the check and the exit code follow. A stale or
 * unreadable tracker is skipped: its repo name is not settled yet.
 */
async function checkLabels(checks: readonly Check[], write: boolean, gh: Pick<GitHubPort, 'run'>): Promise<PassOutcome> {
  const lines: string[] = []
  let failed = 0
  for (const check of checks) {
    if (check.error !== null || check.full === null || check.full.toLowerCase() !== check.repo.toLowerCase()) continue
    try {
      const missing = await missingLabels(gh, check.repo)
      if (missing.length === 0) continue
      const names = missing.map((label) => label.name).join(', ')
      if (!write) {
        failed += 1
        lines.push(`missing-labels ${check.repo}: ${names}`)
        continue
      }
      for (const label of missing) await createLabel(gh, check.repo, label, { repo: check.repo })
      lines.push(`created labels on ${check.repo}: ${names}`)
    } catch (error) {
      failed += 1
      lines.push(`label check failed for ${check.repo}: ${errorLine(error)}`)
    }
  }
  return { lines, failed, fix: 'run `docketship doctor --write` to create the missing labels' }
}

/** #139: each GitHub-tracked registry entry with whether its repo is public (`gh api repos/<repo> --jq .private` prints `false`). An unreadable repo counts as not public; the registry pass already reports it. */
async function leakTargets(projects: ReturnType<typeof readRegistry>, gh: Pick<GitHubPort, 'run'>): Promise<LeakTarget[]> {
  const targets: LeakTarget[] = []
  for (const project of projects) {
    const repo = parseGithubRepo(project.tracker ?? null)
    if (repo === null) continue
    let isPublic = false
    try {
      isPublic = (await gh.run(['api', `repos/${repo}`, '--jq', '.private'])).stdout.trim() === 'false'
    } catch {
      // The registry pass names the read error.
    }
    targets.push({ project: project.name, dir: project.dir, repo, isPublic })
  }
  return targets
}

/** docketship#4088: `exceeds-ceiling <repo>: <key> <declared>, ceiling <cap> (<layer>)` for each repo whose registry entry or repo file declares `auto_merge`, `risk` or `scope_risk.story` beyond the workspace ceiling. No ceiling: no repo file is read. */
async function readExceedingCeiling(projects: ReturnType<typeof readRegistry>, defaultConfigPath: string | undefined, gh: Pick<GitHubPort, 'run'>): Promise<string[]> {
  let defaults: DefaultConfig = EMPTY_DEFAULT_CONFIG
  try {
    if (defaultConfigPath !== undefined) defaults = loadDefaultConfig(defaultConfigPath)
  } catch {
    return []
  }
  const ceiling = defaults.ceiling
  if (ceiling === undefined) return []
  const lines: string[] = []
  for (const project of projects) {
    const repo = parseGithubRepo(project.tracker ?? null)
    if (repo === null) continue
    const override = Object.fromEntries(POLICY_KEYS.flatMap((key) => (project[key] === undefined ? [] : [[key, project[key]]])))
    let file = null
    try {
      file = (await readRepoFile(repo, null, gh, ports().clock.now())).policy
    } catch {
      // An unreadable file leaves the registry's own values to check; `docketship policy <repo>` names the read error.
    }
    const keys = resolvePolicy(defaults, override, file)
    for (const key of ['auto_merge', 'risk', 'scope_risk'] as const) {
      const { capped, layer } = keys[key]
      if (capped === undefined || (layer !== 'repo-override' && layer !== 'repo-file')) continue
      const declared = key === 'scope_risk' ? (capped.from as { story?: unknown }).story : capped.from
      const label = key === 'scope_risk' ? 'scope_risk.story' : key
      lines.push(`exceeds-ceiling ${repo}: ${label} ${String(declared)}, ceiling ${String(key === 'auto_merge' ? ceiling.auto_merge : ceiling.risk)} (${layer})`)
    }
  }
  return lines
}

export async function doctorMain(argv: string[], packageRoot?: string): Promise<number> {
  return runDoctor(argv, { out: (line) => console.log(line), err: (line) => console.error(line), packageRoot, machine: { ...liveMachineProbes(packageRoot), repoToken: repoTokenProbe(), leak: leakProbe() }, stateUrl: stateUrlFromEnv(), hub: { exists: existsSync, open: (path, opts) => openHubStore({ path, ...(opts.readOnly ? { readOnly: true } : {}) }) } })
}
