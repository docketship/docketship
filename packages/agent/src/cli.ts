// #2061: `docketship agent run --hub <url>`. This machine's agent: it reads T3 and reports the threads to a hub over the agent link, and runs the hub's
// commands on T3. Everything outside the package is injected; the CLI entry (cli-main.ts) supplies the real T3 reader and client.
import type { SessionHarness } from '../../../src/harness/index.js'
import { SHARED_TOKEN_DEPRECATION } from '../../../src/config/env-file.js'
import { createAgent, type LedgerReport, type SocketFactory } from './agent.js'
import type { T3Commands } from './commands.js'
import { watchLoopDelay } from './loop-delay.js'
import type { ThreadReader } from './reader.js'
import { createSamplers, type SamplerSources } from './samplers.js'
import { createWsSocketFactory } from './ws-socket.js'

export const AGENT_USAGE = 'agent run --hub <url> [--harness t3|claude-code] [--sweeps]'
const AGENT_LINK_PATH = '/agent-link'
const USAGE_ERROR = 2

/** The harness behind this machine's `SessionHarness`: `t3` (default) is T3 Code; `claude-code` runs `claude -p` directly in the worktree, with no T3 in the session path. */
const AGENT_HARNESSES = ['t3', 'claude-code'] as const
export type AgentHarnessKind = (typeof AGENT_HARNESSES)[number]
const isHarnessKind = (value: string): value is AgentHarnessKind => (AGENT_HARNESSES as readonly string[]).includes(value)

export interface AgentT3 {
  reader: ThreadReader
  commands: T3Commands
  /** T3's own environment id, for the `open` link; null when T3 did not answer. */
  environmentId: string | null
  /** portable-loop.md T-series: this machine's T3 behind the harness-agnostic `SessionHarness`; absent for a test double that has none. */
  harness?: SessionHarness
  /** #2066: starts watching T3's database and calls `onChange` per write and `onError` when the watcher fails after start; undefined when no watcher could start. Absent: the agent reads on its slow poll only. */
  watch?: (onChange: () => void, onError: () => void) => (() => void) | undefined
  /** docketship#4012: removes what the commands hold on this machine (the journey host's scratch checkouts); called once when the agent stops. Absent: nothing to remove. */
  close?: () => Promise<void>
  /** #2364: T3's host-resource reading (`server.getHostResources`); absent: the agent sends no resource samples. */
  hostResources?: SamplerSources['hostResources']
  /** docketship#3448: T3's `server.getConfig` provider snapshot; absent: the agent sends no account samples. */
  providers?: SamplerSources['t3Providers']
}

/** #2072: what the agent reports besides threads: this machine's registry repos and its picker.db ledger. */
export interface AgentSync {
  registry: () => readonly string[]
  ledger: () => LedgerReport | undefined
}

export interface AgentCliDeps {
  /** #2687: this machine's tailnet IPv4 addresses, for the hello. Absent: none are reported. */
  tailnetAddresses?: () => readonly string[]
  /** docketship#3686: the `cli.js` this agent runs from, for the hello. Absent: none is reported. */
  cliPath?: () => string | undefined
  env: Readonly<Record<string, string | undefined>>
  hostname(): string
  /** docketship#2500: this machine's 1-minute load average, sent with each resources sample. Absent: none is sent. */
  loadOne?: () => number
  /** docketship#3005: the share of CPU time not idle over the last 60 s, sent with each resources sample as `cpuBusy`. Absent: none is sent. */
  cpuBusy?: () => number | undefined
  out(line: string): void
  err(line: string): void
  newId(): string
  now(): Date
  /** Resolves on SIGTERM or SIGINT. */
  untilStopped(): Promise<void>
  /** The T3 on this machine: the thread reader and the command client. `hub` is the hub's base URL, which the theme setup's report returns through. `options.harness` picks the `SessionHarness` returned in `AgentT3.harness`. */
  t3(hub: string, options?: { harness: AgentHarnessKind }): Promise<AgentT3>
  /** The registry and picker.db sources. Absent: the agent reports threads only. */
  sync?: () => Promise<AgentSync | undefined>
  /** #2365: starts this machine's worktree sweeps (finished stories, stale done-check worktrees); called only with `--sweeps`. Absent: none run. */
  sweeps?: () => Promise<{ stop(): void } | undefined>
  /** #2365: starts rotation of the agent's own launchd logs. Absent: none rotate. */
  rotateLogs?: () => { stop(): void }
  /** #2364: the local sources of the activity and token samplers (T3's open threads, `cswap list`). Absent: the agent sends neither. */
  sampling?: () => Promise<Pick<SamplerSources, 'openThreads' | 'cswapList' | 'accountKey' | 'identityKey' | 'workspaceIdOf' | 'memoryPressure' | 'turnUsage' | 'openRouterKey' | 'openRouterKeyHash' | 'agyUsage' | 'antigravityKey'> | undefined>
  /** Builds the agent's socket from the bearer token. Default: a `ws` client that sends the bearer on the handshake. */
  createSocket?: (token: string) => SocketFactory
  /** Milliseconds between T3 reads. Default: the agent's own. */
  pollIntervalMs?: number
}

/** The agent-link WebSocket URL for a hub's base URL: `http` becomes `ws`, `https` becomes `wss`, and the path is appended to the base's own. */
export function agentLinkUrl(hub: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(hub)
  } catch {
    return undefined
  }
  const scheme = { 'http:': 'ws:', 'https:': 'wss:', 'ws:': 'ws:', 'wss:': 'wss:' }[parsed.protocol]
  if (scheme === undefined) return undefined
  return `${scheme}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}${AGENT_LINK_PATH}`
}

interface Parsed {
  hub: string | undefined
  help: boolean
  sweeps: boolean
  harness: string | undefined
}

function parse(argv: readonly string[]): Parsed | string {
  const parsed: Parsed = { hub: undefined, help: false, sweeps: false, harness: undefined }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? ''
    if (arg === '--help') parsed.help = true
    else if (arg === '--sweeps') parsed.sweeps = true
    else if (arg === '--hub') {
      const value = argv[i + 1]
      if (value === undefined) return '--hub needs a value'
      parsed.hub = value
      i += 1
    } else if (arg === '--harness') {
      const value = argv[i + 1]
      if (value === undefined) return '--harness needs a value'
      parsed.harness = value
      i += 1
    } else return `unknown argument ${arg}`
  }
  return parsed
}

/** `docketship agent ...`: returns the exit code. */
export async function agentCli(argv: readonly string[], deps: AgentCliDeps): Promise<number> {
  const [sub, ...rest] = argv
  const parsed = parse(rest)
  if (sub !== 'run' || typeof parsed === 'string') {
    deps.err(`${typeof parsed === 'string' ? `${parsed}\n` : ''}usage: ${AGENT_USAGE}`)
    return USAGE_ERROR
  }
  if (parsed.help) {
    deps.out(`usage: ${AGENT_USAGE}\nReports this machine's T3 threads to the hub and runs its commands. --harness (or DOCKETSHIP_HARNESS) picks the session harness: t3 (default) or claude-code. Needs DOCKETSHIP_API_TOKEN (a named write token on the hub; the deprecated DOCKETSHIP_HUB_TOKEN works as a fallback), and with the t3 harness DOCKETSHIP_TOKEN (T3's); the claude-code harness runs without T3.`)
    return 0
  }
  const harness = parsed.harness ?? deps.env.DOCKETSHIP_HARNESS ?? 't3'
  if (!isHarnessKind(harness)) {
    deps.err(`unknown harness ${harness}: use ${AGENT_HARNESSES.join(' or ')}\nusage: ${AGENT_USAGE}`)
    return USAGE_ERROR
  }
  const hub = parsed.hub ?? deps.env.DOCKETSHIP_HUB_URL
  if (hub === undefined || hub === '') {
    deps.err(`no hub url: pass --hub or set DOCKETSHIP_HUB_URL\nusage: ${AGENT_USAGE}`)
    return USAGE_ERROR
  }
  // docketship#3: a named API token (`DOCKETSHIP_API_TOKEN`) is the agent's credential; the shared `DOCKETSHIP_HUB_TOKEN` is the fallback and prints its deprecation line.
  const named = deps.env.DOCKETSHIP_API_TOKEN
  const shared = deps.env.DOCKETSHIP_HUB_TOKEN
  const token = named !== undefined && named !== '' ? named : shared
  if (token === undefined || token === '') {
    deps.err('no token: set DOCKETSHIP_API_TOKEN (docketship setup or join writes one), or the deprecated DOCKETSHIP_HUB_TOKEN')
    return USAGE_ERROR
  }
  if (token === shared && token !== named) deps.err(SHARED_TOKEN_DEPRECATION)
  const hubUrl = agentLinkUrl(hub)
  if (hubUrl === undefined) {
    deps.err(`the hub url ${hub} is not an http, https, ws or wss URL`)
    return USAGE_ERROR
  }
  const stopped = deps.untilStopped()
  const t3 = await deps.t3(hub, { harness })
  const sync = await deps.sync?.()
  const machineId = deps.hostname()
  const sampling = await deps.sampling?.()
  // docketship#4712: launchd adds no time to a line, so each line written to the log carries the time, and so does each line of a multi-line message such as a stack.
  const writeTimed = (text: string): void => {
    for (const line of text.replace(/\n$/, '').split('\n')) deps.out(`${deps.now().toISOString()} ${line}`)
  }
  const samplers = createSamplers({
    host: machineId,
    now: deps.now,
    warn: writeTimed,
    ...(sampling?.openThreads === undefined ? {} : { openThreads: sampling.openThreads }),
    ...(sampling?.cswapList === undefined ? {} : { cswapList: sampling.cswapList }),
    ...(sampling?.accountKey === undefined ? {} : { accountKey: sampling.accountKey }),
    ...(sampling?.identityKey === undefined ? {} : { identityKey: sampling.identityKey }),
    ...(sampling?.workspaceIdOf === undefined ? {} : { workspaceIdOf: sampling.workspaceIdOf }),
    ...(sampling?.turnUsage === undefined ? {} : { turnUsage: sampling.turnUsage }),
    ...(sampling?.openRouterKey === undefined ? {} : { openRouterKey: sampling.openRouterKey }),
    ...(sampling?.openRouterKeyHash === undefined ? {} : { openRouterKeyHash: sampling.openRouterKeyHash }),
    ...(sampling?.agyUsage === undefined ? {} : { agyUsage: sampling.agyUsage }),
    ...(sampling?.antigravityKey === undefined ? {} : { antigravityKey: sampling.antigravityKey }),
    ...(t3.providers === undefined ? {} : { t3Providers: t3.providers }),
    ...(sampling?.memoryPressure === undefined ? {} : { memoryPressure: sampling.memoryPressure }),
    ...(t3.hostResources === undefined ? {} : { hostResources: t3.hostResources }),
    ...(deps.loadOne === undefined ? {} : { loadOne: deps.loadOne }),
    ...(deps.cpuBusy === undefined ? {} : { cpuBusy: deps.cpuBusy }),
  })
  // docketship#4618: every line the link writes carries the time it was written.
  const log = (line: string): void => writeTimed(`agent: ${line}`)
  const agent = createAgent({
    samplers,
    hubUrl,
    machineId,
    agentVersion: deps.env.DOCKETSHIP_AGENT_VERSION ?? 'dev',
    t3EnvironmentId: t3.environmentId,
    ...(deps.tailnetAddresses === undefined ? {} : { tailnetAddresses: deps.tailnetAddresses }),
    ...(deps.cliPath === undefined ? {} : { cliPath: deps.cliPath }),
    bootId: deps.newId(),
    reader: t3.reader,
    commands: t3.commands,
    ...(t3.watch === undefined ? {} : { watch: t3.watch }),
    createSocket: deps.createSocket === undefined ? createWsSocketFactory(token, log) : deps.createSocket(token),
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle) },
    log,
    ...(sync === undefined ? {} : { registry: sync.registry, ledger: sync.ledger }),
    ...(deps.pollIntervalMs === undefined ? {} : { pollIntervalMs: deps.pollIntervalMs }),
  })
  agent.start()
  const loopDelay = watchLoopDelay((ms) => log(`event loop blocked: no timer ran for ${ms} ms`))
  const rotation = deps.rotateLogs?.()
  // docketship#2365: off by default while a bridge runs on the machine (two deleters would race on one worktree); #2368 turns it on at bridge shutdown.
  const sweeps = parsed.sweeps ? await deps.sweeps?.() : undefined
  log(`${machineId} reporting to ${hubUrl}`)
  await stopped
  sweeps?.stop()
  rotation?.stop()
  loopDelay.stop()
  agent.stop()
  await t3.close?.()
  return 0
}
