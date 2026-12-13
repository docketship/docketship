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
import { checkRepoToken, type RepoTokenCredential, type RepoTokenProbe } from './doctor-repo-token.js'
import { readEnv, withEnvFile } from '../../config/env-file.js'
import { nodeSatisfies, runMachineChecks, type DoctorProbes } from './doctor-machine.js'
import { ports } from '../../ports/index.js'
import { openHubStore } from '../../adapters/hub-store.js'
import { defaultT3DbPath, withT3Db } from '../../t3/db.js'
import { SUPPORTED_T3 } from '../../t3/supported.js'
import { z } from 'zod'

import { errorMessage } from '../../util/errors.js'
import { parseCommandArgs } from '../args.js'
import { srcRootUrl } from '../../util/src-root-url.js'
import { hubStorePathIn } from '../../../packages/hub/src/repo-rename.js'
import { checkAliases, checkMirror, readRepo, type DoctorHub } from './doctor-readiness.js'

/** Where this module's paths resolve from: its old `src/` root file in source, the bundle chunk once built (`src/util/src-root-url.ts`). */
const SRC_ROOT_URL = srcRootUrl(import.meta.url, 2)
const USAGE = 'usage: docketship doctor [--registry <path>] [--config <path>] [--write] | docketship doctor --offline\n'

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
  const parsed = parseCommandArgs(argv, { options: { registry: { type: 'string' }, write: { type: 'boolean' }, offline: { type: 'boolean' } } }, io, USAGE)
  if (parsed === undefined) return 1
  const code = parsed.values.offline === true ? runOffline(io) : await runChecks(parsed.configPath, parsed.values.registry, parsed.values.write === true, io)
  io.out(HEALTH_HINT)
  return code
}

/** docketship#5125: the last line of every doctor run. The doctor checks the install and its config; `docketship health` reads the store, the relay, the hub and the machines as they are now. */
const HEALTH_HINT = 'run docketship health for live checks'

async function runChecks(configPath: string, registry: string | undefined, write: boolean, io: DoctorIo): Promise<number> {
  let registryPath = registry

  // The config names the registry and the local layout that resolves an entry's `dir` from its name; `--registry` still
  // reads the layout when a config exists, and a test with no config writes `dir` into its fixture instead.
  let layout: ReturnType<typeof layoutFor> | undefined
  let defaultConfigPath: string | undefined
  let noRelay = false
  let aliases: Array<{ from: string; to: string }> = []
  let stateDir: string | undefined
  let machine = io.machine
  try {
    const config = loadConfig(configPath)
    noRelay = config.relay === undefined
    if (machine !== undefined) machine = { ...machine, t3Url: machine.t3Url ?? config.t3Url, config: machine.config ?? { githubApp: config.githubApp !== undefined, stateStore: config.stateStore === undefined ? undefined : /^([a-z][a-z0-9+.-]*):/i.exec(config.stateStore.url)?.[1]?.toLowerCase() ?? 'unknown', relay: config.relay !== undefined } }
    registryPath ??= config.registryPath
    aliases = config.repoAliases ?? []
    stateDir = config.stateDir
    layout = layoutFor(config)
    defaultConfigPath = config.defaultConfigPath
  } catch (error) {
    if (registryPath === undefined) {
      if (machine !== undefined) await runMachineChecks(machine, io.out)
      io.err(`${errorLine(error)}\n`)
      return 1
    }
  }

  const machineFailures = machine === undefined ? 0 : await runMachineChecks(machine, io.out)

  if (registryPath === undefined) {
    io.err('no registry configured: set registryPath in the config or pass --registry <path>\n')
    return 1
  }
  let raw: string
  let projects: ReturnType<typeof readRegistry>
  try {
    raw = (io.read ?? ((path) => readFileSync(path, 'utf8')))(registryPath)
    projects = readRegistry(registryPath, undefined, layout)
  } catch (error) {
    io.err(`${errorLine(error)}\n`)
    return 1
  }

  const gh = withAppReads(io.gh ?? ghPort)
  const checks: Check[] = []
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

  // #135: one registered GitHub repo is enough to exercise the hub's token route with each credential kind.
  const tokenRepo = projects.map((project) => parseGithubRepo(project.tracker ?? null)).find((repo): repo is string => repo !== null)
  const tokenFailures = machine?.repoToken === undefined || tokenRepo === undefined ? 0 : await checkRepoToken(machine.repoToken, tokenRepo, io.out)

  const exceeding = await readExceedingCeiling(projects, defaultConfigPath, gh)
  let stale = 0
  let unreadable = 0
  let archived = 0
  for (const check of checks) {
    if (check.error !== null) {
      unreadable += 1
      io.out(`unreadable ${check.repo}: ${check.error}`)
    } else if (check.full !== null && check.full.toLowerCase() !== check.repo.toLowerCase()) {
      stale += 1
      io.out(`stale ${check.repo} -> ${check.full}`)
    } else if (check.archived) {
      archived += 1
      io.out(`archived ${check.repo}`)
    } else {
      io.out(`ok ${check.repo}`)
    }
  }

  for (const line of exceeding) io.out(line)

  // docketship#137: an alias onto an archived or missing repo, and hub rows for numbers a registered repo lacks.
  const aliasFaults = await checkAliases(gh, aliases)
  for (const line of aliasFaults) io.out(line)
  let mirrorRemaining = 0
  const hubPath = stateDir === undefined ? undefined : hubStorePathIn(stateDir)
  if (io.hub !== undefined && hubPath !== undefined && io.hub.exists(hubPath)) {
    const hub = io.hub.open(hubPath, { readOnly: !write })
    try {
      const report = await checkMirror(gh, hub, checks.filter((check) => check.error === null).map((check) => check.repo), write)
      for (const line of report.lines) io.out(line)
      mirrorRemaining = report.remaining
    } finally {
      hub.close()
    }
  }
  const labelProblems = await checkLabels(checks, write, gh, io)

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
      ;(io.write ?? writeJson)(registryPath, data)
      io.out(`wrote ${stale} tracker${stale === 1 ? '' : 's'} to ${registryPath}`)
    } catch (error) {
      io.err(`${errorLine(error)}\n`)
      return 1
    }
    stale = 0
  } else if (stale > 0) {
    io.err(`${stale} stale tracker${stale === 1 ? '' : 's'}; rerun with --write to update the registry`)
  }

  if (noRelay) io.out(NO_RELAY_NOTICE)

  return stale === 0 && unreadable === 0 && archived === 0 && aliasFaults.length === 0 && mirrorRemaining === 0 && machineFailures === 0 && tokenFailures === 0 && labelProblems === 0 ? 0 : 1
}

/**
 * docketship#136: the labels docketship reads or writes (`src/core/docketship-labels.ts`) that a resolved tracker lacks. One `missing-labels <repo>: <names>` line per repo; with
 * `--write`, each is created with the list's colour and description. Returns the number of repos still missing a label or unreadable, so the exit code follows. A stale or
 * unreadable tracker is skipped: its repo name is not settled yet.
 */
async function checkLabels(checks: readonly Check[], write: boolean, gh: Pick<GitHubPort, 'run'>, io: DoctorIo): Promise<number> {
  let problems = 0
  for (const check of checks) {
    if (check.error !== null || check.full === null || check.full.toLowerCase() !== check.repo.toLowerCase()) continue
    try {
      const missing = await missingLabels(gh, check.repo)
      if (missing.length === 0) continue
      const names = missing.map((label) => label.name).join(', ')
      if (!write) {
        problems += 1
        io.out(`missing-labels ${check.repo}: ${names}`)
        continue
      }
      for (const label of missing) await createLabel(gh, check.repo, label, { repo: check.repo })
      io.out(`created labels on ${check.repo}: ${names}`)
    } catch (error) {
      problems += 1
      io.out(`label check failed for ${check.repo}: ${errorLine(error)}`)
    }
  }
  if (problems > 0 && !write) io.err(`${problems} repo${problems === 1 ? '' : 's'} missing docketship labels; rerun with --write to create them`)
  return problems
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

/** #135: the hub URL and each credential kind from the process environment and `~/.config/docketship/env`. */
function repoTokenProbe(): RepoTokenProbe {
  const env = withEnvFile(ports().env.all())
  const credentials: RepoTokenCredential[] = []
  for (const [name, suffix] of [['DOCKETSHIP_API_TOKEN', 'API_TOKEN'], ['DOCKETSHIP_HUB_TOKEN', 'HUB_TOKEN']] as const) {
    const value = readEnv(env, suffix)
    if (value !== undefined) credentials.push({ name, value })
  }
  return { hubUrl: readEnv(env, 'HUB_URL'), credentials, fetch: (input, init) => ports().env.fetch(input, init) }
}

const EnvironmentReply = z.object({ serverVersion: z.string(), orchestrationProtocolVersion: z.number().int() })

/** The real probes: the running Node, programs through `ports().env`, T3's HTTP and database through `ports().t3`. */
function liveProbes(packageRoot: string | undefined): DoctorProbes {
  const t3DbPath = defaultT3DbPath()
  let manifestRange: string | undefined
  try {
    const root = packageRoot ?? fileURLToPath(new URL('../', SRC_ROOT_URL))
    manifestRange = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { engines?: { node?: string } }).engines?.node
  } catch {
    manifestRange = undefined
  }
  return {
    nodeVersion: process.versions.node,
    nodeRange: manifestRange,
    run: async (file, args) => (await ports().env.run(file, args, { timeoutMs: 10_000 })).stdout,
    t3Environment: async (url) => {
      const response = await ports().t3.fetch(new URL('/.well-known/t3/environment', url))
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const parsed = EnvironmentReply.safeParse(await response.json())
      if (!parsed.success) throw new Error('an unexpected shape (T3 older than ' + SUPPORTED_T3.minVersion + ' omits orchestrationProtocolVersion)')
      return parsed.data
    },
    t3DbPath,
    t3Columns: (table) =>
      withT3Db(t3DbPath, (db) => {
        const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
        return rows.length === 0 ? null : rows.map((row) => row.name)
      }),
    // docketship#3: `agent run` reads a named API token first and the shared token second, so either one counts.
    repoToken: repoTokenProbe(),
    hubToken: (ports().env.get('DOCKETSHIP_API_TOKEN') ?? '') !== '' || (ports().env.get('DOCKETSHIP_HUB_TOKEN') ?? '') !== '' ? 'set' : 'unset',
  }
}

export async function doctorMain(argv: string[], packageRoot?: string): Promise<number> {
  return runDoctor(argv, { out: (line) => console.log(line), err: (line) => console.error(line), packageRoot, machine: liveProbes(packageRoot), hub: { exists: existsSync, open: (path, opts) => openHubStore({ path, ...(opts.readOnly ? { readOnly: true } : {}) }) } })
}
