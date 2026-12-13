// docketship#2345: the real effects behind `docketship setup`: the env file, the service files, the `t3` CLI and a random hub token. The orchestrator (`src/onboard/setup.ts`) takes them as `SetupDeps`.
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { homedir, hostname, networkInterfaces, userInfo } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONFIG_DIR } from '../config/config.js'
import { withEnvFile } from '../config/env-file.js'
import { agentServiceDrift, planAgentService } from '../onboard/agent-service.js'
import { hubPortIn, hubServiceDrift, hubStderrLogOf, planHubService, type HubServiceInput } from '../onboard/hub-service.js'
import type { Probe } from '../onboard/preflight.js'
import { lanAddressOf, userNameOf, type AgentSpec, type HubSpec, type SetupDeps } from '../onboard/setup.js'
import { buildOnboardContext } from '../onboard/context.js'
import { hubOnlyIn, setHubOnly, setHubOrigin, writeMachineConfig } from '../onboard/steps.js'
import { repointHookLinks } from '../hooks/install.js'
import { installSkillsForSetup } from '../skills/install.js'
import { liveReadiness } from '../readiness/live.js'
import { errorMessage } from '../util/errors.js'
import { fixedInstallRoot, fixedInstallStore } from './fixed-install-live.js'
import { askOnTerminal, realHooksDeps } from './hooks-install-live.js'
import { mergeEnvFile, mintT3Session, realCliPath } from './join-live.js'
import { locateOnPath } from './path-lookup.js'
import { runProgram } from './process.js'
import { applyServicePlan } from './service-install.js'
import { realSkillsDeps } from './skills-install-live.js'

const ENV_FILE = join(DEFAULT_CONFIG_DIR, 'env')
const PROBE_TIMEOUT_MS = 15_000
const HUB_REQUEST_TIMEOUT_MS = 2_000

/** Runs `file args`: `ok` is whether it exited 0. A program that is not installed answers `ok: false`. */
const probe: Probe = async (file, args) => {
  try {
    return { ok: true, stdout: (await runProgram(file, args, { timeoutMs: PROBE_TIMEOUT_MS })).stdout }
  } catch {
    return { ok: false, stdout: '' }
  }
}

/** Which service files a machine has (the hub's and the agent's); `docketship update` restarts only those. */
export function servicesInstalledOn(home: string, cliPath: string, uid: number): { hub: boolean; agent: boolean } {
  const hub = planHubService(process.platform, { nodePath: process.execPath, cliPath, port: 0, home, uid })
  const agent = planAgentService(process.platform, { nodePath: process.execPath, cliPath, hubUrl: '', home, uid })
  const present = (plan: typeof hub): boolean => plan.ok && plan.files.every((file) => existsSync(file.path))
  return { hub: present(hub), agent: present(agent) }
}

/** The hub's service file on this machine and the one planned for `input`; undefined with no file on disk. */
function hubServiceOnDisk(input: HubServiceInput): { existing: string; planned: string } | undefined {
  const plan = planHubService(process.platform, input)
  const file = plan.ok ? plan.files[0] : undefined
  return file === undefined || !existsSync(file.path) ? undefined : { existing: readFileSync(file.path, 'utf8'), planned: file.content }
}

/** docketship#5198: whether a listen on `host:port` fails with EADDRINUSE; a listen that succeeds closes before this resolves. */
const addressInUse = (port: number, host: string): Promise<boolean> =>
  new Promise((resolve) => {
    const server = createServer()
    server.once('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'EADDRINUSE'))
    server.listen(port, host, () => server.close(() => resolve(false)))
  })

/** docketship#5198: whether a TCP connect to `host:port` is accepted within a second. */
const accepts = (port: number, host: string): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ port, host })
    const done = (answer: boolean): void => { socket.destroy(); resolve(answer) }
    socket.setTimeout(1000, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })

/**
 * docketship#5198: busy when a listen on the hub's own address fails, or when something accepts on a loopback address.
 * A listen on 0.0.0.0 is not tried for a loopback hub: tailscaled serving the tailnet IP on the same port would fail it while the hub binds fine.
 * The connects catch a wildcard listener macOS lets a 127.0.0.1 listen coexist with, which would take a browser's localhost (::1) requests.
 */
const portBusy = async (port: number, host: string): Promise<boolean> =>
  (await addressInUse(port, host)) || (await accepts(port, '127.0.0.1')) || (await accepts(port, '::1'))

/** docketship#5198: `GET /api/build` is the hub route that needs no credential; it answers `{"build": "<id>"}`. */
async function answersAsHub(hubUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${hubUrl}/api/build`, { signal: AbortSignal.timeout(HUB_REQUEST_TIMEOUT_MS) })
    const body: unknown = res.ok ? await res.json() : undefined
    return typeof body === 'object' && body !== null && 'build' in body && typeof body.build === 'string'
  } catch {
    return false
  }
}

/** One GET of `url`: true on any HTTP status. */
async function hubAnswers(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(HUB_REQUEST_TIMEOUT_MS) })
    return true
  } catch {
    return false
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export function realSetupDeps(out: (line: string) => void, err: (line: string) => void): SetupDeps {
  const home = homedir()
  const cliPath = realCliPath()
  const uid = process.getuid?.() ?? 0
  const hubInput = (spec: HubSpec): HubServiceInput => ({ nodePath: process.execPath, cliPath: spec.cliPath, port: spec.port, host: spec.host, pathDirs: spec.pathDirs, home, uid })
  const agentPlan = (spec: AgentSpec) => planAgentService(process.platform, { nodePath: process.execPath, cliPath: spec.cliPath, hubUrl: spec.hubUrl, pathDirs: spec.pathDirs, home, uid, ...(spec.harness === undefined ? {} : { harness: spec.harness }) })
  return {
    platform: process.platform,
    existingEnv: () => withEnvFile({}, ENV_FILE),
    servicesInstalled: () => servicesInstalledOn(home, cliPath, uid),
    // #3669, #5177: what the hub's service file on disk lacks against the plan (`--allow-commands`, `PATH`, `bind address`); empty with no file.
    hubServiceStale: (spec) => {
      const files = hubServiceOnDisk(hubInput(spec))
      return files === undefined ? [] : hubServiceDrift(files.existing, files.planned)
    },
    hubServicePort: () => {
      const files = hubServiceOnDisk(hubInput({ port: 0, host: undefined, pathDirs: [], cliPath }))
      return files === undefined ? undefined : hubPortIn(files.existing)
    },
    portBusy,
    answersAsHub,
    agentServiceStale: (spec) => {
      const plan = agentPlan(spec)
      const file = plan.ok ? plan.files[0] : undefined
      return file !== undefined && existsSync(file.path) && agentServiceDrift(readFileSync(file.path, 'utf8'), file.content).length > 0
    },
    locate: (name) => locateOnPath(name, process.env.PATH),
    lanAddress: () => lanAddressOf(networkInterfaces()),
    userName: () => userNameOf(process.env, () => userInfo().username),
    configPresent: () => existsSync(buildOnboardContext().configPath),
    githubAppConfigured: () => {
      try {
        const config: unknown = JSON.parse(readFileSync(buildOnboardContext().configPath, 'utf8'))
        return typeof config === 'object' && config !== null && 'githubApp' in config
      } catch {
        return false
      }
    },
    hubOnlyMarked: () => hubOnlyIn(buildOnboardContext()),
    markHubOnly: (hubOnly) => setHubOnly(buildOnboardContext(), hubOnly),
    writeMachineConfig: (hubOrigin) => {
      const ctx = buildOnboardContext()
      writeMachineConfig(ctx)
      if (hubOrigin !== undefined) setHubOrigin(ctx, hubOrigin)
    },
    probe,
    planHub: (spec) => planHubService(process.platform, hubInput(spec)),
    planAgent: agentPlan,
    paths: { env: ENV_FILE, config: buildOnboardContext().configPath, hubLog: hubStderrLogOf(home) },
    generatePassword: () => randomBytes(18).toString('base64url'),
    hubAnswers,
    readiness: (request) => liveReadiness(request),
    now: () => Date.now(),
    sleep,
    readText: (path) => {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return undefined
      }
    },
    // docketship#3: the token is named after this machine, as `join` names its token, so Settings lists which machine holds it.
    mintApiToken: async (hubUrl, hubToken) => {
      try {
        const res = await fetch(`${hubUrl}/api/api-tokens`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hubToken}` }, body: JSON.stringify({ name: hostname(), scope: 'write' }), signal: AbortSignal.timeout(10_000) })
        if (!res.ok) return { ok: false, message: `the hub answered HTTP ${res.status}` }
        const body: unknown = await res.json().catch(() => null)
        const token = typeof body === 'object' && body !== null && 'token' in body ? body.token : undefined
        return typeof token === 'string' && token !== '' ? { ok: true, token } : { ok: false, message: 'the hub answered no token' }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
    },
    setOwnerPassword: async (hubUrl, hubToken, password) => {
      try {
        const res = await fetch(`${hubUrl}/account/password`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hubToken}` }, body: JSON.stringify({ password }), signal: AbortSignal.timeout(10_000) })
        return res.ok ? { ok: true } : { ok: false, message: `the hub answered HTTP ${res.status}` }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
    },
    confirm: async (question) => (process.stdin.isTTY === true && process.stdout.isTTY === true ? askOnTerminal(question) : false),
    openUrl: (url) => {
      void runProgram(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => {})
    },
    installSkills: (yes, packageRoot) => installSkillsForSetup(yes, realSkillsDeps({ home, packageRoot, out, err })),
    repointHooks: (packageRoot) => repointHookLinks(realHooksDeps({ home, packageRoot, out, err }), packageRoot),
    generateHubToken: () => randomBytes(32).toString('hex'),
    stateStoreUrl: () => `sqlite:${join(home, '.local', 'state', 'docketship', 'hub-state.sqlite')}`,
    mintT3Token: () => mintT3Session('docketship'),
    writeEnv: (entries) => mergeEnvFile(ENV_FILE, entries),
    installHub: async (spec) => {
      const plan = planHubService(process.platform, hubInput(spec))
      if (!plan.ok) return plan
      const applied = await applyServicePlan(plan, home)
      if (!applied.ok) return applied
      return { ok: true, detail: process.platform === 'darwin' ? 'loaded the launchd job com.docketship.docketship-hub' : 'enabled docketship-hub.service for this user' }
    },
    installAgent: async (spec) => {
      const plan = agentPlan(spec)
      if (!plan.ok) return plan
      const applied = await applyServicePlan(plan, home)
      if (!applied.ok) return applied
      return { ok: true, detail: process.platform === 'darwin' ? 'loaded the launchd job com.docketship.docketship-agent' : 'enabled docketship-agent.service for this user' }
    },
    cliPath,
    fixedInstall: fixedInstallStore(fixedInstallRoot(home)),
    out,
    err,
  }
}
