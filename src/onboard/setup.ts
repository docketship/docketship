// docketship#2345, #3305: `npx docketship setup` checks the machine (Homebrew, Tailscale, T3 Code, Claude Code, gh), installs the hub and an agent on it as services that log under `~/Library/Logs/docketship`,
// mints the T3 token through the `t3` CLI, sets the owner's password, publishes the hub on the tailnet after a yes, installs the skills, and prints the setup page URL.
// The hub's state store is a sqlite file, so the machine runs no other database. A second run reads the env file and the service files, finds nothing missing, and changes nothing.
// Every outside effect is injected; `src/adapters/setup-live.ts` supplies the real ones.
// docketship#5177: on Linux, Tailscale is optional (without it the hub binds every address and setup prints its LAN URL), the service files carry a PATH of the directories
// where setup found node, gh, t3 and claude, setup turns on `loginctl enable-linger` after a yes, and a user systemd manager that does not answer stops setup before it writes anything.
// docketship#5198: a hub port another program holds stops setup before it writes anything, and a hub setup started that never answers its health route gets the end of its log printed.
// docketship#5178: run from npm's npx cache, setup first copies the package to `~/.local/share/docketship/<version>` (`src/onboard/fixed-install.ts`); the services and skill links
// name that copy. A newer version installs beside the old one. Setup removes the old folder only in a run where both services installed and the skills install succeeded, so no
// service file or skill link is left naming a removed folder; any other run says the old copy stays, and the next setup reinstalls both services and tries again. A failed copy stops setup before it writes anything.
// docketship#5197: `--hub-only` installs the hub and no agent: no T3 Code or Claude Code check, no T3 token, no skills; it marks the machine config hub-only and prints the `docketship join` step.
// A plain `setup` on a machine marked hub-only stays hub-only while T3 Code or Claude Code is missing, and installs the agent (clearing the mark) once both are on PATH.

import { dirname, join } from 'node:path'
import type { AgentServicePlan } from './agent-service.js'
import { resolveFixedInstall, type FixedInstall, type FixedInstallStore } from './fixed-install.js'
import { LAUNCHD_LABEL as HUB_LABEL, SYSTEMD_UNIT as HUB_UNIT } from './hub-service.js'
import { runPreflight, tailscaleOptionalLine, type Probe, type SetupHarness } from './preflight.js'
import { foundDirs } from './service-path.js'
import { failureReport, type ReadinessReport, type ReadinessRequest } from '../readiness/checks.js'

type Outcome<T> = ({ ok: true } & T) | { ok: false; message: string }

const DEFAULT_HUB_PORT = 8977
/** docketship#5198: the route setup polls after it starts the hub. It needs a credential, so the hub answers 401; any HTTP answer counts. */
const HUB_HEALTH_PATH = '/api/system/health'
const HUB_WAIT_MS = 15_000
const HUB_POLL_MS = 1_000
const HUB_LOG_LINES = 20
const HUB_JOURNAL_ARGS = ['--user', '-u', HUB_UNIT.replace(/\.service$/, ''), '-n', String(HUB_LOG_LINES), '--no-pager']
/** docketship#5156: a hub with no App polls through the `gh` login, so the App is an optional step. */
const GITHUB_APP_OPTIONAL = 'Optional: `docketship github-app register` registers a GitHub App, for events within seconds; it writes the `githubApp` block into ~/.config/docketship/config.json. Until then the hub polls each tracked repo through the gh login every 15 minutes.'
/** docketship#3886: the line that restarts the hub service once `github-app register` has written the `githubApp` block. */
const hubRestartLine = (platform: NodeJS.Platform): string =>
  platform === 'darwin' ? `launchctl kickstart -k gui/$(id -u)/${HUB_LABEL}` : `systemctl --user restart ${HUB_UNIT.replace(/\.service$/, '')}`
const SETUP_USAGE = 'setup [--port <n>] [--harness t3|claude-code] [--hub-only] [--dry-run] [--yes]'
/** docketship#5215: the setup page setup prints and opens, on the hub at `origin` (reqts/v2-setup.md). */
const setupUrl = (origin: string): string => `${origin}/v2/setup`
/** docketship#5197: how a T3 machine joins a hub-only machine. Section 2 of the setup page issues the pairing code (`setup-page` `pair`, good for 15 minutes) and `join` redeems it. */
const joinSteps = (pageUrl: string): string[] => [
  'This machine runs the hub alone (hub-only). To add a T3 machine:',
  `  1. Open ${setupUrl(pageUrl)}, sign in, and in step 2 (Machines) choose Issue a code. The page shows the join command with a pairing code. Once a machine is connected, step 2 reads This machine: choose Add another machine, then Issue a code.`,
  '  2. On the T3 machine, run: npx docketship join <code>',
]
/** Set in the env file once the owner's password is set, so a second run never replaces it. */
const PASSWORD_SET_KEY = 'DOCKETSHIP_PASSWORD_SET'

/** What setup asks the hub service to run: the docketship cli.js, the port, the `--host` address (undefined: loopback) and the found directories the PATH lists. */
export interface HubSpec {
  /** docketship#5178: the fixed copy's cli.js for an npx run, else the cli.js this run executes. */
  cliPath: string
  port: number
  host: string | undefined
  pathDirs: string[]
}

/** What setup asks the agent service to run: the docketship cli.js, the hub URL, the found directories the PATH lists, and the session harness. */
export interface AgentSpec {
  cliPath: string
  hubUrl: string
  pathDirs: string[]
  harness?: SetupHarness
}

/** docketship#5177: the address `hub serve --host` binds without Tailscale, so the LAN and the loopback agent both reach the hub. */
const ALL_ADDRESSES = '0.0.0.0'

/** The login name: `$USER`, else the OS account name (a non-login shell or a container can leave `$USER` unset). */
export function userNameOf(env: Readonly<Record<string, string | undefined>>, osUserName: () => string): string {
  const user = env.USER
  return user === undefined || user === '' ? osUserName() : user
}

interface InterfaceAddress {
  address: string
  family: string | number
  internal: boolean
}

/** Interfaces whose address other machines on the LAN do not reach: loopback, container and VM bridges, VPN tunnels, Tailscale. */
const NOT_LAN = /^(lo|docker|br-|veth|virbr|vmnet|cni|flannel|podman|lxc|tailscale|utun|tun|wg|zt)/

/** The first IPv4 address other machines on the LAN can reach, from `os.networkInterfaces()`; undefined when there is none. */
export function lanAddressOf(interfaces: Readonly<Record<string, readonly InterfaceAddress[] | undefined>>): string | undefined {
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (NOT_LAN.test(name)) continue
    for (const entry of addresses ?? []) {
      if (entry.internal || (entry.family !== 'IPv4' && entry.family !== 4) || entry.address.startsWith('169.254.')) continue
      return entry.address
    }
  }
  return undefined
}

/** docketship#5177: the advice for a machine whose user systemd manager is not reachable (no user bus in a non-login shell). */
const busAdvice = (user: string): string =>
  `systemd's user manager did not answer (\`systemctl --user\` could not connect to the bus), so setup cannot install the services. Run: loginctl enable-linger ${user}. Then: export XDG_RUNTIME_DIR=/run/user/$(id -u). Then run the same command again.`
const isBusFailure = (message: string): boolean => /Failed to connect to bus|XDG_RUNTIME_DIR/i.test(message)

export interface SetupDeps {
  platform: NodeJS.Platform
  /** Runs a program for the checks and for `tailscale serve`; see `src/onboard/preflight.ts`. */
  probe: Probe
  /** What `installHub(spec)` would write and run. Pure. */
  planHub(spec: HubSpec): AgentServicePlan
  /** What `installAgent(spec)` would write and run. Pure. */
  planAgent(spec: AgentSpec): AgentServicePlan
  /** docketship#5177: the absolute path a program is found at on PATH, keeping a symlink's own directory; undefined when it is not found. */
  locate(name: string): string | undefined
  /** docketship#5177: this machine's LAN IPv4 address, or undefined when it has none. */
  lanAddress(): string | undefined
  /** docketship#5177: the login name `loginctl enable-linger` takes. */
  userName(): string
  /** The files setup writes besides the service files, and the hub's stderr log on macOS. */
  paths: { env: string; config: string; hubLog: string }
  /** docketship#5198: whether a listen on `host:port` (the address the hub will bind) fails because a program already holds it. */
  portBusy(port: number, host: string): Promise<boolean>
  /** docketship#5198: the port this machine's hub service file passes; undefined with no file. */
  hubServicePort(): number | undefined
  /** docketship#5198: whether the program listening at `hubUrl` answers `GET /api/build` as a docketship hub does. */
  answersAsHub(hubUrl: string): Promise<boolean>
  /** A new random password for the owner. */
  generatePassword(): string
  /** One GET of `url`: true on any HTTP status, false when nothing answers. */
  hubAnswers(url: string): Promise<boolean>
  /** The clock and the pause the wait for the hub runs on. */
  now(): number
  sleep(ms: number): Promise<void>
  /** A file's text, or undefined when it cannot be read. */
  readText(path: string): string | undefined
  /** docketship#3: `POST <hubUrl>/api/api-tokens` with the hub bearer token: a named `write` API token for this machine's CLI and agent; `token` is its text, shown once. */
  mintApiToken(hubUrl: string, hubToken: string): Promise<Outcome<{ token: string }>>
  /** `POST <hubUrl>/account/password` with the hub bearer token. */
  setOwnerPassword(hubUrl: string, hubToken: string, password: string): Promise<Outcome<unknown>>
  /** Asks a yes/no question; false when there is no terminal to ask on. */
  confirm(question: string): Promise<boolean>
  /** Opens a URL in the default browser; never throws. */
  openUrl(url: string): void
  /** `docketship skills install` (with `--yes` when `yes`) linking into the package at `packageRoot`; 0 only when the links name that package (a no to its question is not 0). */
  installSkills(yes: boolean, packageRoot: string): Promise<number>
  /** docketship#5206: repoints every hook link `docketship hooks install` recorded at `packageRoot`; `ok` is false when one could not be repointed. */
  repointHooks(packageRoot: string): { ok: boolean }
  /** The variables this machine's env file already holds. */
  existingEnv(): Record<string, string | undefined>
  /** Which service files this machine already has. */
  servicesInstalled(): { hub: boolean; agent: boolean }
  /** #3669, #5177, #5178: what the hub service file on this machine lacks against `spec` (`--allow-commands`, `program path`, `PATH`, `bind address`); empty when there is no file or it matches, so a second setup rewrites only a stale file. */
  hubServiceStale(spec: HubSpec): string[]
  /** docketship#5177, #5178: true when the agent service file exists and its program path or PATH differs from `spec`'s. */
  agentServiceStale(spec: AgentSpec): boolean
  /** True when the hub's `config.json` exists. */
  configPresent(): boolean
  /** True when the hub's `config.json` holds a `githubApp` block. */
  githubAppConfigured(): boolean
  /** docketship#5197: true when the hub's `config.json` holds `hubOnly: true`. */
  hubOnlyMarked(): boolean
  /** docketship#5197: sets `hubOnly` in the hub's `config.json` (written first by `writeMachineConfig`), so the hub reports that this machine has no agent. */
  markHubOnly(hubOnly: boolean): void
  /** Writes the hub's `config.json` (with the owner) and an empty registry when they are absent, and sets `hub.origin` when given; never overwrites anything else. */
  writeMachineConfig(hubOrigin?: string): void
  /** A new random bearer for the hub. */
  generateHubToken(): string
  /** The state store URL the hub opens (`sqlite:<path>` in the state directory). */
  stateStoreUrl(): string
  /** A T3 session token for the hub and agent, from this machine's `t3` CLI, with the id of the session that holds it. */
  mintT3Token(): Promise<Outcome<{ token: string; sessionId: string }>>
  /** Merges the entries into the env file. */
  writeEnv(entries: Record<string, string>): void
  /** Writes the hub service for `spec` and starts it. */
  installHub(spec: HubSpec): Promise<Outcome<{ detail: string }>>
  /** Writes the agent service for `spec` and starts it. */
  installAgent(spec: AgentSpec): Promise<Outcome<{ detail: string }>>
  /** The docketship CLI this run executes; the services run the same file, or its fixed copy when it sits in npm's npx cache. */
  cliPath: string
  /** docketship#5178: the folder an npx run installs its fixed copy into, and the file effects on it. */
  fixedInstall: FixedInstallStore
  /** docketship#133: runs the readiness check list against this machine and the hub setup installed. Optional so a caller with no probes skips the step. */
  readiness?(request: ReadinessRequest): Promise<ReadinessReport>
  out(line: string): void
  err(line: string): void
}

function parseArgs(args: string[]): { ok: true; port: number | undefined; dryRun: boolean; yes: boolean; hubOnly: boolean; harness: SetupHarness } | { ok: false } {
  let port: number | undefined
  let dryRun = false
  let yes = false
  let hubOnly = false
  let harness: SetupHarness | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--dry-run') dryRun = true
    else if (arg === '--hub-only') hubOnly = true
    else if (arg === '--yes') yes = true
    else if (arg === '--port' && /^\d+$/.test(args[i + 1] ?? '') && port === undefined) {
      port = Number(args[++i])
      if (port < 1 || port > 65535) return { ok: false }
    } else if (arg === '--harness' && harness === undefined) {
      const value = args[++i]
      if (value !== 't3' && value !== 'claude-code') return { ok: false }
      harness = value
    } else return { ok: false }
  }
  return { ok: true, port, dryRun, yes, hubOnly, harness: harness ?? 't3' }
}

/** The loopback URL's port, or undefined for any other URL. */
function loopbackPort(url: string | undefined): number | undefined {
  if (url === undefined || url === '') return undefined
  try {
    const parsed = new URL(url)
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return undefined
    return parsed.port === '' ? undefined : Number(parsed.port)
  } catch {
    return undefined
  }
}

const missing = (value: string | undefined): boolean => value === undefined || value === ''

/** The lines a dry run prints for one service plan: the files, the directories and the commands. */
function describePlan(name: 'hub' | 'agent', plan: Extract<AgentServicePlan, { ok: true }>, out: (line: string) => void): void {
  for (const dir of plan.dirs) out(`  create directory ${dir}`)
  for (const file of plan.files) out(`  write ${file.path} (mode ${file.mode.toString(8)})`)
  if (plan.runs !== undefined) out(`  the ${name} service runs: ${plan.runs}`)
  for (const command of plan.commands) out(`  run ${command.file} ${command.args.join(' ')}`)
}

/** docketship#5198: true when a program that is not this machine's hub holds `port`. The hub is this machine's when its service file names the port, or the listener answers as a docketship hub. */
async function heldByAnotherProgram(deps: SetupDeps, port: number, host: string, hubUrl: string): Promise<boolean> {
  if (!(await deps.portBusy(port, host))) return false
  return deps.hubServicePort() !== port && !(await deps.answersAsHub(hubUrl))
}

const portTakenLine = (port: number): string =>
  `Another program is listening on port ${port}, so the hub cannot start there. Stop that program, or choose a free port with: docketship setup --port <n>`

/** docketship#5198: polls the hub's health route until it answers; false after `HUB_WAIT_MS`. */
async function waitForHub(deps: SetupDeps, hubUrl: string): Promise<boolean> {
  const deadline = deps.now() + HUB_WAIT_MS
  for (;;) {
    if (await deps.hubAnswers(`${hubUrl}${HUB_HEALTH_PATH}`)) return true
    if (deps.now() >= deadline) return false
    await deps.sleep(HUB_POLL_MS)
  }
}

/** docketship#5198: prints the end of the hub's log: the stderr file on macOS, the user journal on Linux. */
async function printHubLog(deps: SetupDeps): Promise<void> {
  let source = deps.paths.hubLog
  let text: string | undefined
  if (deps.platform === 'linux') {
    source = `journalctl ${HUB_JOURNAL_ARGS.join(' ')}`
    const journal = await deps.probe('journalctl', HUB_JOURNAL_ARGS)
    if (!journal.ok) {
      deps.err(`Could not read the hub log. Run: ${source}`)
      return
    }
    text = journal.stdout
  } else {
    text = deps.readText(source)
    if (text === undefined) {
      deps.err(`No hub log at ${source}, so the hub service may not have started.`)
      return
    }
  }
  const lines = text.trimEnd().split('\n').slice(-HUB_LOG_LINES)
  if (lines.join('') === '') {
    deps.err(`The hub log is empty (${source}).`)
    return
  }
  deps.err(`The end of the hub log (${source}):`)
  for (const line of lines) deps.err(`  ${line}`)
}

/** docketship#5177: turns on lingering after a yes (or `--yes`) so the user's services outlive the login session; prints the command on a no or a failure. Skips a user who already lingers. */
async function keepRunningAfterLogout(deps: SetupDeps, user: string, yes: boolean, services: string): Promise<void> {
  const linger = await deps.probe('loginctl', ['show-user', user, '--property=Linger', '--value'])
  if (linger.ok && linger.stdout.trim() === 'yes') return
  const line = `loginctl enable-linger ${user}`
  if (!(yes || (await deps.confirm(`Keep ${services} running after you log out (runs: ${line})?`)))) {
    deps.out(`${services.charAt(0).toUpperCase()}${services.slice(1)} ${services.includes(' and ') ? 'stop' : 'stops'} when you log out. To keep ${services.includes(' and ') ? 'them' : 'it'} running, run: ${line}`)
    return
  }
  if (!(await deps.probe('loginctl', ['enable-linger', user])).ok) deps.out(`\`${line}\` failed. Run it by hand (it may need sudo) to keep ${services} running after you log out.`)
}

/** docketship#5178: the entries in the fixed-install folder other than `fixed`'s version: older copies and partial folders a killed copy left. */
const staleCopies = (store: FixedInstallStore, fixed: FixedInstall): string[] => store.list().filter((name) => name !== fixed.version)

/** Runs the setup; the exit code is 0 when the hub and agent services are installed. */
export async function setupMachine(args: string[], deps: SetupDeps): Promise<number> {
  // docketship#5178: the older copies still on disk once this run's copy is in place; whatever way the run ends, it says so when they stay.
  const oldCopies: string[] = []
  const code = await runSetup(args, deps, oldCopies)
  if (oldCopies.length > 0) deps.out(`Kept the older docketship copy (${oldCopies.join(', ')}): it stays until the next setup that installs both services and the skills.`)
  return code === 0 && !args.includes('--dry-run') ? await checkReadiness(args, deps) : code
}

/** docketship#133: the last step of a setup that succeeded. A failed check exits 1 with its name and fix. */
async function checkReadiness(args: string[], deps: SetupDeps): Promise<number> {
  if (deps.readiness === undefined) return 0
  const parsed = parseArgs(args)
  if (!parsed.ok) return 0
  const hubOnly = parsed.hubOnly || deps.hubOnlyMarked()
  const hubUrl = `http://127.0.0.1:${parsed.port ?? loopbackPort(deps.existingEnv().DOCKETSHIP_HUB_URL) ?? DEFAULT_HUB_PORT}`
  const report = await deps.readiness({ hubUrl, expect: { t3: !hubOnly && parsed.harness === 't3', claude: !hubOnly, tailscale: deps.platform === 'darwin', githubApp: false, stateStore: true } })
  const lines = failureReport('setup', report)
  for (const line of lines) deps.err(line)
  return lines.length === 0 ? 0 : 1
}

/** `setupMachine`'s steps; `oldCopies` holds the older copy folders from the moment this run's copy is in place until the run removes them. */
async function runSetup(args: string[], deps: SetupDeps, oldCopies: string[]): Promise<number> {
  if (deps.platform !== 'darwin' && deps.platform !== 'linux') {
    deps.err('docketship setup installs the hub and agent on macOS and Linux only.')
    return 1
  }
  const parsed = parseArgs(args)
  if (!parsed.ok) {
    deps.err(`usage: docketship ${SETUP_USAGE}`)
    return 2
  }
  const linux = deps.platform === 'linux'
  const marked = deps.hubOnlyMarked()
  const checks = await runPreflight(deps.platform, deps.probe, { agent: !parsed.hubOnly, harness: parsed.harness })
  // docketship#5197: a machine marked hub-only stays hub-only until T3 Code and Claude Code are both on PATH.
  const hubOnly = parsed.hubOnly || (marked && checks.agentMissing.length > 0)
  const user = linux ? deps.userName() : ''
  const needs = checks.missing.filter((line) => !(hubOnly && checks.agentMissing.includes(line)))
  if (linux && !(await deps.probe('systemctl', ['--user', 'show-environment'])).ok) needs.push(busAdvice(user))
  const tailnetHost = checks.tailnetHost
  if (needs.length > 0 || (tailnetHost === undefined && !linux)) {
    deps.err('docketship setup needs these first, and changed nothing:')
    for (const line of needs) deps.err(`  - ${line}`)
    deps.err('Install or sign in, then run the same command again.')
    // docketship#5215: Tailscale is optional on Linux, so it follows the list as a note; on macOS `needs` already asks for it.
    if (linux && tailnetHost === undefined) deps.err(`Note: ${tailscaleOptionalLine(undefined)}`)
    return 1
  }
  if (hubOnly && !parsed.hubOnly) deps.out('This machine is set up hub-only (setup --hub-only), so setup installs no agent here. To add one, put T3 Code and Claude Code on PATH, then run docketship setup again.')
  const env = deps.existingEnv()
  const heldUrl = env.DOCKETSHIP_HUB_URL
  const heldPort = loopbackPort(heldUrl)
  if (!missing(heldUrl) && heldPort === undefined) {
    deps.err(`This machine's agent already reports to the hub at ${heldUrl}, which another machine runs. Setup installs a hub here; remove DOCKETSHIP_HUB_URL from the env file (~/.config/docketship/env) first if that is what you want.`)
    return 1
  }
  const port = parsed.port ?? heldPort ?? DEFAULT_HUB_PORT
  const hubUrl = `http://127.0.0.1:${port}`
  const tailnetOrigin = tailnetHost === undefined ? undefined : `https://${tailnetHost}:${port}`
  const serveArgs = ['serve', '--bg', `--https=${port}`, hubUrl]
  const serveLine = `tailscale ${serveArgs.join(' ')}`
  const owner = checks.ownerLogin ?? 'owner'
  // docketship#5177: without Tailscale (Linux only) the hub binds every address and other machines reach it at the LAN address; the agent stays on loopback.
  const lanAddress = tailnetHost === undefined ? deps.lanAddress() : undefined
  const lanUrl = lanAddress === undefined ? undefined : `http://${lanAddress}:${port}`
  const pathDirs = foundDirs(deps.locate)
  // docketship#5178: an npx run installs a fixed copy and the services name it.
  const resolved = resolveFixedInstall(deps.fixedInstall, deps.cliPath)
  if (!resolved.ok) {
    deps.err(`docketship setup runs from npm's npx cache and could not read the package version in ${resolved.packageJson}, so it cannot install a copy that npm does not prune. Nothing was changed. Run npm install -g docketship, then docketship setup.`)
    return 1
  }
  const { fixed } = resolved
  const serviceCli = fixed?.cliPath ?? deps.cliPath
  const fixedPresent = fixed?.present === true
  const hubSpec: HubSpec = { cliPath: serviceCli, port, host: lanUrl === undefined ? undefined : ALL_ADDRESSES, pathDirs }
  const agentSpec: AgentSpec = { cliPath: serviceCli, hubUrl, pathDirs, ...(parsed.harness === 'claude-code' ? { harness: 'claude-code' as const } : {}) }
  const hubPlan = deps.planHub(hubSpec)
  const agentPlan = hubOnly ? undefined : deps.planAgent(agentSpec)
  if (!hubPlan.ok) {
    deps.err(hubPlan.message)
    return 1
  }
  if (agentPlan !== undefined && !agentPlan.ok) {
    deps.err(agentPlan.message)
    return 1
  }
  // docketship#5198: a hub on a port another program holds crash-loops, so setup looks before it writes anything.
  const portTaken = await heldByAnotherProgram(deps, port, hubSpec.host ?? '127.0.0.1', hubUrl)
  if (portTaken && !parsed.dryRun) {
    deps.err(portTakenLine(port))
    deps.err('docketship setup changed nothing.')
    return 1
  }
  if (parsed.dryRun) {
    deps.out('Dry run: docketship setup would do the following on this machine and changes nothing now.')
    if (portTaken) {
      deps.out(portTakenLine(port))
      deps.out('Without --dry-run, setup stops here.')
    }
    const agentCheckLabel = hubOnly ? '' : parsed.harness === 'claude-code' ? 'Claude Code, ' : 'T3 Code, Claude Code, '
    const t3TokenLabel = hubOnly || parsed.harness === 'claude-code' ? '' : 'the T3 token, '
    deps.out(`Checks passed: ${tailnetHost === undefined ? '' : `Tailscale (${tailnetHost}), `}${agentCheckLabel}GitHub CLI (${owner}).`)
    if (hubOnly) deps.out('Hub-only: this machine would run the hub alone, with no agent service and no skills.')
    else if (parsed.harness === 'claude-code') deps.out('Harness: claude-code (runs Claude Code directly without T3 Code).')
    if (tailnetHost === undefined) deps.out(lanUrl === undefined ? `Tailscale is not signed in and this machine has no LAN address: the hub would listen on ${hubUrl} only.` : `Tailscale is not signed in: the hub would listen on every address (--host ${ALL_ADDRESSES}) and other machines on the LAN would reach it at ${lanUrl}.`)
    deps.out('Files and commands, in order:')
    deps.out(`  write ${deps.paths.env} (the hub token, ${t3TokenLabel}the hub URL and the state store URL)`)
    deps.out(`  write ${deps.paths.config} (owner ${owner}${hubOnly ? '; hubOnly true' : ''}${tailnetOrigin === undefined ? '' : `; hub.origin ${tailnetOrigin} after a yes to the tailnet question`})`)
    if (fixed !== undefined) deps.out(fixedPresent ? `  keep ${fixed.dir} (it already holds docketship ${fixed.version})` : `  copy ${fixed.from} to ${join(fixed.dir, 'node_modules')} (docketship ${fixed.version} and its dependencies, out of npm's npx cache)`)
    describePlan('hub', hubPlan, deps.out)
    if (agentPlan !== undefined) describePlan('agent', agentPlan, deps.out)
    deps.out(`  set the owner's password through ${hubUrl}/account/password`)
    if (tailnetOrigin !== undefined) deps.out(`  after a yes: run ${serveLine}`)
    if (linux) deps.out(`  after a yes: run loginctl enable-linger ${user}`)
    if (!hubOnly) deps.out('  run docketship skills install')
    if (fixed !== undefined) for (const old of staleCopies(deps.fixedInstall, fixed)) deps.out(`  remove ${join(deps.fixedInstall.root, old)} once the services and skills run ${fixed.version}`)
    deps.out(`  open ${setupUrl(lanUrl ?? hubUrl)}`)
    deps.out(`The hub would listen on ${lanUrl === undefined ? hubUrl : `every address, port ${port} (${lanUrl} on the LAN, ${hubUrl} here)`}.`)
    if (hubOnly) for (const line of joinSteps(tailnetOrigin ?? lanUrl ?? hubUrl)) deps.out(line)
    return 0
  }
  // docketship#5178: the copy lands before the env file, the config or any service file changes, so a failed copy leaves the machine as it was.
  if (fixed !== undefined && !fixedPresent) {
    const copied = deps.fixedInstall.copy(fixed.from, fixed.dir)
    if (!copied.ok) {
      deps.err(`Could not copy docketship ${fixed.version} to ${fixed.dir}: ${copied.message}`)
      deps.err('Nothing was installed and the services this machine had still run as before. Free the space or fix the permission, then run the same command again.')
      return 1
    }
  }
  if (fixed !== undefined) oldCopies.push(...staleCopies(deps.fixedInstall, fixed).map((name) => join(deps.fixedInstall.root, name)))
  // docketship#5178: a run that still has an older copy to remove installs both services again, so the copy goes only after both installed in this run.
  const cleanup = oldCopies.length > 0
  const services = deps.servicesInstalled()
  if (hubOnly && services.agent) deps.out('Hub-only: setup left the agent service that already runs on this machine in place.')
  const urlChanged = env.DOCKETSHIP_HUB_URL !== hubUrl

  const entries: Record<string, string> = {}
  if (missing(env.DOCKETSHIP_HUB_TOKEN)) entries.DOCKETSHIP_HUB_TOKEN = deps.generateHubToken()
  if (missing(env.DOCKETSHIP_STATE_URL)) entries.DOCKETSHIP_STATE_URL = deps.stateStoreUrl()
  if (urlChanged) entries.DOCKETSHIP_HUB_URL = hubUrl
  const needT3Token = !hubOnly && parsed.harness === 't3' && missing(env.DOCKETSHIP_TOKEN)
  const needConfig = !deps.configPresent()
  const needPassword = env[PASSWORD_SET_KEY] !== '1'
  // docketship#3: the named token is this machine's CLI and agent credential; the shared hub token stays the hub's own startup config.
  const needApiToken = missing(env.DOCKETSHIP_API_TOKEN)

  const hubStale = services.hub ? deps.hubServiceStale(hubSpec) : []
  const installHub = !services.hub || urlChanged || hubStale.length > 0 || cleanup
  const installAgent = !hubOnly && (!services.agent || urlChanged || deps.agentServiceStale(agentSpec) || cleanup)
  // docketship#5197: the first --hub-only run marks the config; a plain run that installs the agent on a marked machine clears the mark.
  const markTo = hubOnly ? (marked ? undefined : true) : marked ? false : undefined
  if (!needT3Token && !needConfig && !needPassword && !needApiToken && Object.keys(entries).length === 0 && !installHub && !installAgent && markTo === undefined && (fixed === undefined || fixedPresent)) {
    deps.out(`docketship is already installed on this machine${hubOnly ? ' hub-only: the hub service is in place' : ': the hub and agent services are in place'} and the env file holds the tokens. Nothing changed.`)
    deps.out(`Setup page: ${setupUrl(lanUrl ?? hubUrl)}`)
    if (hubOnly) for (const line of joinSteps(lanUrl ?? hubUrl)) deps.out(line)
    if (!deps.githubAppConfigured()) deps.out(GITHUB_APP_OPTIONAL)
    return 0
  }

  const publish = tailnetOrigin !== undefined && (parsed.yes || (await deps.confirm(`Publish the hub on your tailnet at ${tailnetOrigin}/ (runs: ${serveLine})?`)))
  if (needT3Token) {
    const minted = await deps.mintT3Token()
    if (!minted.ok) {
      deps.err(`Could not mint this machine's T3 token: ${minted.message}`)
      deps.err('Nothing was installed. Fix that, then run the same command again.')
      return 1
    }
    entries.DOCKETSHIP_TOKEN = minted.token
  }
  if (Object.keys(entries).length > 0) deps.writeEnv(entries)
  if (needConfig || publish) deps.writeMachineConfig(publish ? tailnetOrigin : undefined)
  if (markTo !== undefined) deps.markHubOnly(markTo)
  const busFailed = (message: string): void => {
    if (linux && isBusFailure(message)) deps.err(busAdvice(user))
  }

  const details: string[] = []
  if (installHub) {
    const hub = await deps.installHub(hubSpec)
    if (!hub.ok) {
      deps.err(`The hub service did not install: ${hub.message}`)
      busFailed(hub.message)
      deps.err(`The tokens are in the env file. Start the hub by hand with: docketship hub serve --port ${port}`)
      return 1
    }
    details.push(hub.detail)
    if (hubStale.length > 0) {
      const other = hubStale.filter((reason) => reason !== '--allow-commands')
      details.push(`rewrote the hub service file${other.length === 0 ? '' : ` (${other.join(', ')})`} and restarted the hub${hubStale.includes('--allow-commands') ? ' with --allow-commands, so Start, Settle, Message and pairing work' : ''}`)
    }
  }
  if (installAgent) {
    const agent = await deps.installAgent(agentSpec)
    if (!agent.ok) {
      deps.err(`The agent service did not install: ${agent.message}`)
      busFailed(agent.message)
      deps.err(`The hub is running. Start the agent by hand with: docketship agent run --hub ${hubUrl}${parsed.harness === 'claude-code' ? ' --harness claude-code' : ''}`)
      return 1
    }
    details.push(agent.detail)
  }
  if (details.length > 0) deps.out(`Installed docketship on this machine: ${details.join('; ')}.`)
  if (linux) await keepRunningAfterLogout(deps, user, parsed.yes, hubOnly ? 'the hub' : 'the hub and agent')
  if (tailnetHost === undefined) {
    if (lanUrl === undefined) deps.out(`This machine has no LAN address, so the hub listens on ${hubUrl} only.`)
    deps.out(tailscaleOptionalLine(lanUrl))
  }

  if ((installHub || needPassword || needApiToken) && !(await waitForHub(deps, hubUrl))) {
    deps.err(`The hub did not answer at ${hubUrl}${HUB_HEALTH_PATH} within ${HUB_WAIT_MS / 1000} s.`)
    await printHubLog(deps)
    if (needPassword || needApiToken) {
      deps.err(`The services are installed. Run the same command again once the hub answers, and setup ${needPassword ? 'sets the password' : 'mints the API token'} then.`)
    } else {
      deps.err('The services are installed, so a second setup changes nothing. Once the hub answers, run what this run skipped:')
      if (publish) deps.err(`  ${serveLine}`)
      deps.err('  docketship skills install')
    }
    return 1
  }
  // docketship#3: the token is written the moment the hub issues it, so a failed password step later keeps it.
  if (needApiToken) {
    const minted = await deps.mintApiToken(hubUrl, entries.DOCKETSHIP_HUB_TOKEN ?? env.DOCKETSHIP_HUB_TOKEN ?? '')
    if (!minted.ok) {
      deps.err(`The named API token was not minted: ${minted.message}`)
      deps.err('The services are installed. Run the same command again once the hub accepts the request, and setup mints it then.')
      return 1
    }
    deps.writeEnv({ DOCKETSHIP_API_TOKEN: minted.token })
  }
  let password: string | undefined
  if (needPassword) {
    const fresh = deps.generatePassword()
    const set = await deps.setOwnerPassword(hubUrl, entries.DOCKETSHIP_HUB_TOKEN ?? env.DOCKETSHIP_HUB_TOKEN ?? '', fresh)
    if (!set.ok) {
      deps.err(`The owner's password was not set: ${set.message}`)
      return 1
    }
    deps.writeEnv({ [PASSWORD_SET_KEY]: '1' })
    password = fresh
  }

  if (publish) {
    const served = await deps.probe('tailscale', serveArgs)
    if (!served.ok) {
      deps.err(`\`${serveLine}\` failed. The services are installed; run that line by hand once Tailscale allows serving, then open ${setupUrl(tailnetOrigin ?? hubUrl)}.`)
      return 1
    }
  }

  // docketship#5197: a hub-only machine installs no skills, so its older copies go once the hub service runs the new one.
  const skills = hubOnly ? 0 : await deps.installSkills(parsed.yes, dirname(dirname(serviceCli)))
  if (skills !== 0) deps.out('The docketship skills were not installed. Run: docketship skills install')
  // docketship#5206: the recorded hook links name the older copy too; they move before it goes, whether or not this machine installs skills.
  const hooks = fixed === undefined ? { ok: true } : deps.repointHooks(dirname(dirname(serviceCli)))
  if (!hooks.ok) deps.out('Some docketship hook links were not repointed, so the older copy stays. Run docketship setup again from a docketship version that ships those hooks.')
  // docketship#5178: both services installed and the skill links name the new copy, so the older copies go. A failed or declined skills install, or a hook link left on an older copy, keeps them.
  if (skills === 0 && hooks.ok) {
    for (const old of oldCopies.splice(0)) deps.fixedInstall.remove(old)
  }

  const pageUrl = publish && tailnetOrigin !== undefined ? tailnetOrigin : (lanUrl ?? hubUrl)
  deps.out(`Hub: ${pageUrl}/`)
  deps.out(`Setup page: ${setupUrl(pageUrl)}`)
  if (hubOnly) for (const line of joinSteps(pageUrl)) deps.out(line)
  if (password !== undefined) {
    deps.out(`Sign in as ${owner} with this password. It is shown once; save it now: ${password}`)
  }
  // docketship#5215: the v2 setup page has no passkey card; `/settings` has it.
  if (publish) deps.out(`Register a passkey at ${pageUrl}/settings; the passkey works at the tailnet address above.`)
  else if (tailnetOrigin !== undefined) deps.out(`To reach the hub from your other machines, run: ${serveLine}`)
  deps.out('The hub takes a few seconds to start; reload the page if it does not answer yet.')
  if (!deps.githubAppConfigured()) {
    deps.out(GITHUB_APP_OPTIONAL)
    deps.out(`After it prints the App's installation URL and you have installed the App, restart the hub: ${hubRestartLine(deps.platform)}`)
  }
  deps.openUrl(setupUrl(pageUrl))
  if (fixed !== undefined) deps.out(`The services and skills run docketship ${fixed.version} from ${fixed.dir}, a copy npm does not prune. \`docketship uninstall\` removes it.`)
  return 0
}
