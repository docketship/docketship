// docketship#2346: the real effects behind `docketship join`: the hub call, the `t3` CLI, the env file, and the agent service files and commands. The orchestrator (`src/onboard/join.ts`) takes them as `JoinDeps`.
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { DEFAULT_CONFIG_DIR, MINIMAL_CONFIG } from '../config/config.js'
import { withEnvFile } from '../config/env-file.js'
import type { JoinDeps } from '../onboard/join.js'
import { planAgentService } from '../onboard/agent-service.js'
import { foundDirs } from '../onboard/service-path.js'
import { installSkillsForSetup } from '../skills/install.js'
import { liveReadiness } from '../readiness/live.js'
import { errorMessage } from '../util/errors.js'
import { fixedInstallRoot, fixedInstallStore } from './fixed-install-live.js'
import { applyServicePlan } from './service-install.js'
import { locateOnPath } from './path-lookup.js'
import { runProgram } from './process.js'
import { realSkillsDeps } from './skills-install-live.js'

const ENV_FILE = join(DEFAULT_CONFIG_DIR, 'env')
const REDEEM_TIMEOUT_MS = 15_000
const T3_TIMEOUT_MS = 30_000

/** `POST <hubUrl>/pair/redeem {code, machineName}`: the hub's named API token (docketship#3; an older hub answers `hubToken`), or the message to show: the hub's own refusal text, or why the hub did not answer. */
export async function redeemPairing(hubUrl: string, code: string, machineName: string, fetchFn: typeof fetch = fetch): Promise<Awaited<ReturnType<JoinDeps['redeem']>>> {
  let res: Response
  try {
    res = await fetchFn(`${hubUrl}/pair/redeem`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, machineName }), signal: AbortSignal.timeout(REDEEM_TIMEOUT_MS) })
  } catch (error) {
    return { ok: false, message: `Could not reach the hub at ${hubUrl}: ${errorMessage(error)}. This machine must be able to open that URL (a LAN address, a tailnet name or public HTTPS).` }
  }
  const body: unknown = await res.json().catch(() => null)
  const field = (name: string): unknown => (typeof body === 'object' && body !== null ? (body as Record<string, unknown>)[name] : undefined)
  const apiToken = field('apiToken')
  if (res.ok && typeof apiToken === 'string' && apiToken !== '') return { ok: true, apiToken }
  const token = field('hubToken')
  if (res.ok && typeof token === 'string' && token !== '') return { ok: true, hubToken: token }
  const error = field('error')
  return { ok: false, message: typeof error === 'string' ? error : `The hub at ${hubUrl} answered HTTP ${res.status} to the pairing code.` }
}

/** Reads the token and session id from `t3 auth session issue --json`. The message never carries the output, which holds the token. */
export function parseIssuedSession(stdout: string): Awaited<ReturnType<JoinDeps['mintT3Token']>> {
  let body: unknown
  try {
    body = JSON.parse(stdout)
  } catch {
    return { ok: false, message: 'the t3 CLI printed no JSON session' }
  }
  const field = (name: string): unknown => (typeof body === 'object' && body !== null ? (body as Record<string, unknown>)[name] : undefined)
  const token = field('token')
  const sessionId = field('sessionId')
  if (typeof token !== 'string' || token === '') return { ok: false, message: 'the t3 CLI printed no token' }
  if (typeof sessionId !== 'string' || sessionId === '') return { ok: false, message: 'the t3 CLI printed no session id' }
  return { ok: true, token, sessionId }
}

/** Merges `entries` into the env file: a key already there is replaced in place, a new key is appended. The file is created owner-only. */
export function mergeEnvFile(path: string, entries: Record<string, string>): void {
  const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n') : []
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const pending = new Map(Object.entries(entries))
  const next = lines.map((line) => {
    const key = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1]
    if (key === undefined || !pending.has(key)) return line
    const value = pending.get(key)
    pending.delete(key)
    return `${key}=${value}`
  })
  for (const [key, value] of pending) next.push(`${key}=${value}`)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${next.join('\n')}\n`, { mode: 0o600 })
  chmodSync(path, 0o600)
}

/** docketship#5222: writes `MINIMAL_CONFIG` to `path` unless a file is already there; the `wx` flag leaves a file that appears in between untouched. */
export function writeConfigIfAbsent(path: string): { path: string; written: boolean } {
  if (existsSync(path)) return { path, written: false }
  mkdirSync(dirname(path), { recursive: true })
  try {
    writeFileSync(path, `${JSON.stringify(MINIMAL_CONFIG, null, 2)}\n`, { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { path, written: false }
    throw error
  }
  return { path, written: true }
}

/** This run's docketship CLI file with symlinks resolved; the services run the same file. */
export function realCliPath(): string {
  const entry = process.argv[1] ?? ''
  try {
    return realpathSync(entry)
  } catch {
    return entry
  }
}

/** `t3 auth session issue`: a 90-day T3 session token labelled `label`, or why the `t3` CLI could not issue one. */
export async function mintT3Session(label: string): Promise<Awaited<ReturnType<JoinDeps['mintT3Token']>>> {
  try {
    const { stdout } = await runProgram('t3', ['auth', 'session', 'issue', '--ttl', '90d', '--label', label, '--json'], { timeoutMs: T3_TIMEOUT_MS })
    return parseIssuedSession(stdout)
  } catch (error) {
    return { ok: false, message: `${errorMessage(error)} (this machine needs the T3 Code CLI, \`t3\`, on its PATH)` }
  }
}

export function realJoinDeps(out: (line: string) => void, err: (line: string) => void): JoinDeps {
  const home = homedir()
  const cliPath = realCliPath()
  return {
    platform: process.platform,
    existingEnv: () => withEnvFile({}, ENV_FILE),
    readiness: (request) => liveReadiness(request),
    mintT3Token: () => mintT3Session('docketship-agent'),
    revokeT3Session: async (sessionId) => {
      try {
        await runProgram('t3', ['auth', 'session', 'revoke', sessionId], { timeoutMs: T3_TIMEOUT_MS })
        return { ok: true }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
    },
    machineName: () => hostname(),
    redeem: (hubUrl, code, machineName) => redeemPairing(hubUrl, code, machineName),
    writeEnv: (entries) => mergeEnvFile(ENV_FILE, entries),
    writeConfig: () => writeConfigIfAbsent(join(DEFAULT_CONFIG_DIR, 'config.json')),
    installAgent: async (hubUrl, serviceCli, harness) => {
      // docketship#5177: the unit's PATH lists where node, gh, t3 and claude are found, as `setup` writes it.
      const plan = planAgentService(process.platform, { nodePath: process.execPath, cliPath: serviceCli, hubUrl, home, uid: process.getuid?.() ?? 0, pathDirs: foundDirs((name) => locateOnPath(name, process.env.PATH)), ...(harness === undefined ? {} : { harness }) })
      if (!plan.ok) return plan
      const applied = await applyServicePlan(plan, home)
      if (!applied.ok) return applied
      return { ok: true, detail: process.platform === 'darwin' ? 'loaded the launchd job com.docketship.docketship-agent' : 'enabled docketship-agent.service for this user (run `loginctl enable-linger $USER` to keep it running after logout)' }
    },
    installSkills: (yes, packageRoot) => installSkillsForSetup(yes, realSkillsDeps({ home, packageRoot, out, err })),
    cliPath,
    fixedInstall: fixedInstallStore(fixedInstallRoot(home)),
    out,
    err,
  }
}
