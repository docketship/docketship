// docketship#2386: the recovery ladder behind `docketship tailnet recover`. No I/O: every effect goes through `TailnetRecoverPorts`.

import { healthUrls, parseTailnetStatus, type TailnetNodes } from './tailnet-nodes.js'

const POLL_MS = 5_000
const WAIT_MS = 60_000
const AFTER_SERVE_MS = 15_000
const APP_EXIT_POLL_MS = 1_000
const APP_EXIT_POLLS = 10

export interface TailnetRecoverPorts {
  /** Runs `tailscale <args>` and resolves its stdout; rejects when the command fails. */
  tailscale(args: readonly string[]): Promise<string>
  /** GET the url over https; the status, or `null` when the connection fails or times out. */
  probeHealth(url: string): Promise<number | null>
  /** The pid of the running Tailscale.app process, or `null` when none or several run. */
  appPid(): Promise<number | null>
  /** Terminates exactly this pid. */
  killPid(pid: number): Promise<void>
  /** Runs `open -a Tailscale`. */
  openApp(): Promise<void>
  /** Runs one pass of the tailnet-serve job (launchd/tailnet-serve.ts `sync`). */
  runServeSync(): Promise<void>
  sleep(ms: number): Promise<void>
  now(): Date
  /** Appends one line to the recover log. */
  appendLog(line: string): Promise<void>
}

type Step = 'A' | 'B' | 'C'
type Outcome = 'healthy' | 'peer-offline' | 'peer-t3-down' | 'recovered' | 'not-recovered' | 'needs-login' | 'dry-run'

export interface PeerHealth {
  name: string
  ping: boolean
  /** The https /health status; `null` when the connection failed. */
  https: number | null
  /** The control plane reports this peer `Online: false` (asleep or off). Nothing on this machine can fix that, so it counts as ok. */
  offline: boolean
  /** The peer pings and its `tailscale serve` answers https with a status other than 200 (a 502 when no T3 listens behind it). The tailnet path works; only that machine's T3 is down, and nothing on this machine can fix it. */
  t3Down: boolean
  /** No Tailscale fault on this machine: the peer is offline, or it pings and answers https (any status). */
  ok: boolean
}

interface StepRecord {
  step: Step
  result: string
}

export interface RecoverReport {
  outcome: Outcome
  /** `tailscale status --json` BackendState, or `unreachable` when the CLI failed or printed no JSON. */
  backendState: string
  peers: PeerHealth[]
  steps: StepRecord[]
  /** Entries in `tailscale serve status --json` `TCP`; `null` when that command failed. */
  serveMappings: number | null
  /** Dry run: the step a real run would take first. */
  wouldTake?: Step
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** `tailscale status --json`: BackendState and its nodes (`null` when the CLI failed or printed no status). */
async function readStatus(ports: TailnetRecoverPorts): Promise<{ backendState: string; nodes: TailnetNodes | null }> {
  try {
    const raw = await ports.tailscale(['status', '--json'])
    const nodes = parseTailnetStatus(raw)
    if (nodes === null) return { backendState: 'unreachable', nodes: null }
    const state: unknown = JSON.parse(raw)
    return { backendState: isRecord(state) && typeof state.BackendState === 'string' ? state.BackendState : 'unreachable', nodes }
  } catch {
    return { backendState: 'unreachable', nodes: null }
  }
}

async function readServeMappings(ports: TailnetRecoverPorts): Promise<number | null> {
  try {
    const serve: unknown = JSON.parse(await ports.tailscale(['serve', 'status', '--json']))
    return isRecord(serve) && isRecord(serve.TCP) ? Object.keys(serve.TCP).length : 0
  } catch {
    return null
  }
}

/** Probes each url in order and stops at the first 200. Returns that 200, else the first status any port gave, else `null`. */
async function probeT3(ports: TailnetRecoverPorts, urls: readonly string[]): Promise<number | null> {
  let seen: number | null = null
  for (const url of urls) {
    const status = await ports.probeHealth(url)
    if (status === 200) return status
    seen ??= status
  }
  return seen
}

async function probePeer(ports: TailnetRecoverPorts, name: string, online: boolean, domain: string | null): Promise<PeerHealth> {
  if (!online) return { name, ping: false, https: null, offline: true, t3Down: false, ok: true }
  const ping = await ports.tailscale(['ping', '-c', '1', name]).then(
    () => true,
    () => false,
  )
  const https = domain === null ? null : await probeT3(ports, healthUrls(name, domain))
  const t3Down = ping && https !== null && https !== 200
  return { name, ping, https, offline: false, t3Down, ok: ping && https !== null }
}

interface Probe {
  backendState: string
  /** `tailscale status --json` answered, so the peer list is known. */
  known: boolean
  peers: PeerHealth[]
}

/** Reads the peers from `tailscale status --json` and probes each one except this machine. */
async function probePeers(ports: TailnetRecoverPorts): Promise<Probe> {
  const { backendState, nodes } = await readStatus(ports)
  const peers: PeerHealth[] = []
  if (nodes !== null) for (const peer of nodes.peers) if (peer.name !== nodes.self) peers.push(await probePeer(ports, peer.name, peer.online, nodes.domain))
  return { backendState, known: nodes !== null, peers }
}

/** With no status there is no peer list, and that is not healthy. */
const allOk = (probe: Probe): boolean => probe.known && probe.peers.every((peer) => peer.ok)

/** The probe lists at least one peer, so `allOk` rests on a probe that ran. */
const hasPeers = (probe: Probe): boolean => probe.peers.length > 0

/**
 * Polls every 5 s until the peers answer or `timeoutMs` has passed; returns the last probe. Elapsed time counts each sleep plus the measured
 * duration of each probe (`ports.now()`), starting at `elapsedMs`, because a wedged daemon makes one `tailscale status --json` call take its
 * full 15 s timeout (docketship#2856). `trust` rejects a probe that passes with nothing to show for it.
 */
async function waitHealthy(ports: TailnetRecoverPorts, timeoutMs: number, elapsedMs = 0, trust: (probe: Probe) => boolean = () => true): Promise<Probe> {
  let waited = elapsedMs
  for (;;) {
    const began = ports.now().getTime()
    const probe = await probePeers(ports)
    waited += Math.max(0, ports.now().getTime() - began)
    if ((allOk(probe) && trust(probe)) || waited >= timeoutMs) return probe
    await ports.sleep(POLL_MS)
    waited += POLL_MS
  }
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? 'error'

async function attempt(action: () => Promise<void>): Promise<string> {
  try {
    await action()
    return 'ok'
  } catch (error) {
    return `failed: ${reason(error)}`
  }
}

async function runStep(ports: TailnetRecoverPorts, step: Step): Promise<string> {
  if (step === 'A') return attempt(async () => void (await ports.tailscale(['up'])))
  if (step === 'C') return attempt(() => ports.runServeSync())
  let result = 'ok'
  const opened = await attempt(async () => {
    // The pid is captured first and that pid alone is terminated; no name pattern ever reaches a kill.
    const pid = await ports.appPid()
    if (pid === null) {
      result = 'opened only; no single Tailscale.app pid'
    } else {
      await ports.killPid(pid)
      // `open -a` on a still-quitting app only focuses it, so wait until the app's pid is gone.
      for (let i = 0; i < APP_EXIT_POLLS && (await ports.appPid()) !== null; i++) await ports.sleep(APP_EXIT_POLL_MS)
    }
    await ports.openApp()
  })
  return opened === 'ok' ? result : opened
}

/** The step a run takes first for this diagnosis; `login` when only the owner can act. */
function firstStep(backendState: string): Step | 'login' {
  if (backendState === 'NeedsLogin' || backendState === 'NoState') return 'login'
  return backendState === 'Stopped' ? 'A' : 'B'
}

export async function recover(ports: TailnetRecoverPorts, opts: { dryRun: boolean }): Promise<RecoverReport> {
  const startedAt = ports.now().getTime()
  const firstProbe = await probePeers(ports)
  const { backendState } = firstProbe
  const first = firstProbe.peers
  const serveMappings = await readServeMappings(ports)
  const report: RecoverReport = { outcome: 'healthy', backendState, peers: first, steps: [], serveMappings }
  if (allOk(firstProbe)) {
    if (first.some((peer) => peer.t3Down)) return { ...report, outcome: 'peer-t3-down' }
    return first.some((peer) => peer.offline) ? { ...report, outcome: 'peer-offline' } : report
  }

  const start = firstStep(backendState)
  if (start === 'login') return { ...report, outcome: 'needs-login' }
  if (opts.dryRun) return { ...report, outcome: 'dry-run', wouldTake: start }

  const ladder: Step[] = start === 'A' ? ['A', 'B', 'C'] : ['B', 'C']
  let probe = firstProbe
  // A node that is Running with dead peers gets the same 60 s grace before the app restart that step A's result gets. The grace counts from the
  // run's start, so the first probe and the serve read spend part of it. When the first probe could not read the status, a later status with
  // no peers proves nothing about the peers, so it does not end the grace.
  if (start === 'B') {
    probe = await waitHealthy(ports, WAIT_MS, ports.now().getTime() - startedAt, (p) => firstProbe.known || p.peers.length > 0)
    // No step ran, so this is not a recovery: the daemon answered on its own and every peer answers.
    if (allOk(probe) && (firstProbe.known || probe.peers.length > 0)) return { ...report, outcome: 'healthy', backendState: probe.backendState, peers: probe.peers }
  }
  for (const step of ladder) {
    report.steps.push({ step, result: await runStep(ports, step) })
    // A daemon that has just restarted can answer with no peers yet; `every` on that empty list is true, so a peerless probe proves nothing
    // after a step and the wait goes on (docketship#2881).
    probe = await waitHealthy(ports, step === 'C' ? AFTER_SERVE_MS : WAIT_MS, 0, hasPeers)
    if (allOk(probe) && hasPeers(probe)) return { ...report, outcome: 'recovered', backendState: probe.backendState, peers: probe.peers }
  }
  // A report written after a step carries the state of the last probe, so it matches its peers; the first read only chose the step (docketship#3716).
  return { ...report, outcome: 'not-recovered', backendState: probe.backendState, peers: probe.peers }
}
