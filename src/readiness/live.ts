// docketship#133: the real probes behind the readiness list. `docketship doctor`, `setup`, `join` and the hub build their context from these; every effect goes through `ports()`.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { DEFAULT_CONFIG_DIR, loadConfig, type Config } from '../config/config.js'
import { hubTargetOf, readEnv, withEnvFile } from '../config/env-file.js'
import { localLeakDenylistIfPresent } from '../adapters/leak-denylist-live.js'
import { ports } from '../ports/index.js'
import { defaultT3DbPath, withT3Db } from '../t3/db.js'
import { SUPPORTED_T3 } from '../t3/supported.js'
import { errorMessage } from '../util/errors.js'
import { srcRootUrl } from '../util/src-root-url.js'
import { runReadiness, type ReadinessReport, type ReadinessRequest } from './checks.js'
import type { DoctorProbes, LeakProbes, LiveComponent, RepoTokenCredential, RepoTokenProbe } from './probes.js'

/** Where this module's paths resolve from: its `src/` root in source, the bundle chunk once built (`src/util/src-root-url.ts`). */
const SRC_ROOT_URL = srcRootUrl(import.meta.url, 2)
const HUB_REQUEST_MS = 5_000

const EnvironmentReply = z.object({ serverVersion: z.string(), orchestrationProtocolVersion: z.number().int() })

/** The machine probes: the running Node, programs through `ports().env`, T3's HTTP and database through `ports().t3`. */
export function liveMachineProbes(packageRoot?: string): DoctorProbes {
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
    hubToken: (ports().env.get('DOCKETSHIP_API_TOKEN') ?? '') !== '' || (ports().env.get('DOCKETSHIP_HUB_TOKEN') ?? '') !== '' ? 'set' : 'unset',
  }
}

/** docketship#135: the hub URL and each credential kind from the process environment and `~/.config/docketship/env`. */
export function repoTokenProbe(): RepoTokenProbe {
  const env = withEnvFile(ports().env.all())
  const credentials: RepoTokenCredential[] = []
  for (const [name, suffix] of [['DOCKETSHIP_API_TOKEN', 'API_TOKEN'], ['DOCKETSHIP_HUB_TOKEN', 'HUB_TOKEN']] as const) {
    const value = readEnv(env, suffix)
    if (value !== undefined) credentials.push({ name, value })
  }
  return { hubUrl: readEnv(env, 'HUB_URL'), credentials, fetch: (input, init) => ports().env.fetch(input, init) }
}

/** docketship#139: the leak denylist the pre-commit guard reads, and `git config user.email` in a checkout. */
export function leakProbe(): LeakProbes {
  return {
    denylist: localLeakDenylistIfPresent(),
    gitEmail: async (dir) => {
      try {
        return (await ports().env.run('git', ['-C', dir, 'config', 'user.email'], { timeoutMs: 10_000 })).stdout.trim() || undefined
      } catch {
        return undefined
      }
    },
  }
}

/** DOCKETSHIP_STATE_URL from the process environment or the env file (`setup` writes it there); undefined when neither sets it. */
export function stateUrlFromEnv(envFile?: string): string | undefined {
  return readEnv(withEnvFile(ports().env.all(), envFile), 'STATE_URL')
}

/** The machine probes with what the loaded config adds: its `t3Url` and which of the GitHub App, the state store and the relay it names. `envStateUrl` is DOCKETSHIP_STATE_URL, the store `setup` names in the env file; `stateStore.url` in the config beats it. */
export function withConfig(probes: DoctorProbes, config: Config, envStateUrl?: string): DoctorProbes {
  const stateUrl = config.stateStore?.url ?? envStateUrl
  return {
    ...probes,
    t3Url: probes.t3Url ?? config.t3Url,
    config: probes.config ?? { githubApp: config.githubApp !== undefined, stateStore: stateUrl === undefined ? undefined : /^([a-z][a-z0-9+.-]*):/i.exec(stateUrl)?.[1]?.toLowerCase() ?? 'unknown', relay: config.relay !== undefined },
  }
}

/** The hub at `hubUrl`: up when `GET /api/system/health` answers 200 with this machine's token, down with the reason otherwise. */
async function probeHub(hubUrl: string, token: string | undefined): Promise<LiveComponent> {
  const base = hubUrl.replace(/\/+$/, '')
  try {
    const res = await ports().env.fetch(`${base}/api/system/health`, { headers: token === undefined ? {} : { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(HUB_REQUEST_MS) })
    if (res.ok) return { status: 'up', reason: `${base} answers` }
    const refused = res.status === 401 || res.status === 403
    return { status: 'down', reason: `${base} answered HTTP ${res.status}${refused ? (token === undefined ? ' (no DOCKETSHIP_API_TOKEN is set)' : ' (the token was refused)') : ''}` }
  } catch (error) {
    return { status: 'down', reason: `${base} did not answer: ${errorMessage(error)}` }
  }
}

/** What `setup` and `join` run at their end: the machine checks against this machine's config, and the hub at `request.hubUrl`. */
export async function liveReadiness(request: ReadinessRequest, configPath: string = join(DEFAULT_CONFIG_DIR, 'config.json')): Promise<ReadinessReport> {
  let machine = liveMachineProbes()
  const envFile = join(configPath, '..', 'env')
  try {
    machine = withConfig(machine, loadConfig(configPath), stateUrlFromEnv(envFile))
  } catch {
    // No loadable config: the github-app and state-store checks read it as missing, which `setup` writes.
  }
  const token = hubTargetOf({ envFile }, () => ports().env.all())?.token
  return runReadiness({ machine, live: { hub: () => probeHub(request.hubUrl, token) }, expect: request.expect }, () => new Date(ports().clock.now()))
}
