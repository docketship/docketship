// docketship#2361: the hub's `setup` and `machine` services. The bridge's `/api/setup/*`, `/api/theme-setup`, `/api/host-appearance`, `/api/t3-theme` and `/api/tailnet-access` read or write the local machine; the hub asks the
// agent on that machine through the `machine` command (packages/agent/src/machine-ops.ts) and answers the bridge's body shapes. The writes are command verbs: a hub started without `--allow-commands` answers them 403 (app.ts).
import type { MachineOp } from '@docketship/contracts'
import { BadRequest, NotFound, Unavailable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { AgentLink } from './agent-link.ts'
import { serviceSchemas } from './schemas.ts'

/** The wait for a read the page shell makes on each visit: a slow or absent agent must not hold the page. */
const SHELL_READ_TIMEOUT_MS = 3000

export interface MachineFacts {
  /** Runs `op` on the machine that answers machine commands and returns the reply body. Rejects with Unavailable when no connected agent serves them. */
  run(op: MachineOp, body?: unknown, timeoutMs?: number): Promise<Record<string, unknown>>
  /** The Mac's appearance for the page shell; null when it cannot be read. The last good read answers a failed one, so one bad read never flips the page. */
  hostAppearance(): Promise<'light' | 'dark' | null>
  /** The saved T3 theme's `html[data-theme="t3-synced"]` rule; empty before the first report or when the agent cannot answer. */
  syncedThemeCss(): Promise<string>
}

/**
 * The machine to ask: `preferred` (the launch default machine) when its agent is connected and serves `machine`, else the one connected agent that serves it. Two such agents and no preferred one is
 * ambiguous, so the hub names the choice instead of picking one.
 */
export function createMachineFacts(link: Pick<AgentLink, 'connected' | 'serves' | 'machineOn'>, preferred?: string): MachineFacts {
  const machine = (): string => {
    const serving = link.connected().filter((id) => link.serves(id, 'machine'))
    if (preferred !== undefined && serving.includes(preferred)) return preferred
    const [only, ...rest] = serving
    if (only === undefined) throw new Unavailable('No connected agent serves machine commands')
    if (rest.length > 0) throw new Unavailable(`Several connected agents serve machine commands (${serving.join(', ')}); start the hub with --default-machine`)
    return only
  }
  let lastGoodAppearance: 'light' | 'dark' | null = null
  const run: MachineFacts['run'] = async (op, body, timeoutMs) => {
    const reply = await link.machineOn(machine(), { op, ...(body === undefined ? {} : { body }) }, timeoutMs)
    if (reply.machine === undefined) throw new Unavailable(`The agent replied to ${op} without an answer`)
    return reply.machine
  }
  return {
    run,
    async hostAppearance() {
      const read = await run('host-appearance', undefined, SHELL_READ_TIMEOUT_MS).then((body) => body.appearance, () => null)
      if (read === 'light' || read === 'dark') lastGoodAppearance = read
      return lastGoodAppearance
    },
    async syncedThemeCss() {
      const css = await run('theme-css', undefined, SHELL_READ_TIMEOUT_MS).then((body) => body.css, () => '')
      return typeof css === 'string' ? css : ''
    },
  }
}

/** The records `GET /api/machine/{id}` serves, each the op and the body shape of the bridge route of the same purpose. */
const RECORD_OPS: Readonly<Record<string, MachineOp>> = {
  't3-theme': 't3-theme',
  'host-appearance': 'host-appearance',
  'tailnet-access': 'tailnet-access',
  'theme-setup': 'theme-reported-at',
}

/** `GET /api/machine/{id}` (`t3-theme`, `host-appearance`, `tailnet-access`, `theme-setup`) and `POST /api/machine:sync-theme`. */
export class MachineService {
  constructor(private readonly facts: MachineFacts) {}

  async get(id: string): Promise<Record<string, unknown>> {
    const op = RECORD_OPS[id]
    if (op === undefined) throw new NotFound(`No machine record ${id}`)
    return this.facts.run(op)
  }

  /** Launches the T3 theme setup thread on the machine and answers `{ threadId }`, as `POST /api/theme-setup` does. */
  async 'sync-theme'(): Promise<Record<string, unknown>> {
    return this.facts.run('theme-sync')
  }
}

const bodyOf = (data: unknown): unknown => {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new BadRequest('The request body must be a JSON object')
  return data
}

/** `GET /api/setup` and the five setup writes. The agent validates each body with the bridge's own schema, so a bad one answers 400 with the bridge's text. */
export class SetupService {
  constructor(private readonly facts: MachineFacts) {}

  async find(): Promise<Record<string, unknown>> {
    return this.facts.run('setup')
  }
  async 'apply-repos'(data: unknown): Promise<Record<string, unknown>> {
    return this.facts.run('setup-repos', bodyOf(data))
  }
  async 'apply-repo-setup'(data: unknown): Promise<Record<string, unknown>> {
    return this.facts.run('setup-repo-setup', bodyOf(data))
  }
  async 'record-choice'(data: unknown): Promise<Record<string, unknown>> {
    return this.facts.run('setup-choices', bodyOf(data))
  }
  async 'sign-in'(): Promise<Record<string, unknown>> {
    return this.facts.run('setup-sign-in')
  }
  async 'apply-first-view'(): Promise<Record<string, unknown>> {
    return this.facts.run('setup-first-view')
  }
}

/** The machine id of `POST /api/machines/{id}:revoke`, `:probe` and `:journey`, as the agent reports it in its hello. */
const machineIdOf = (params: Params, verb: 'revoke' | 'probe' | 'journey' = 'revoke'): string => {
  const id: unknown = 'recordId' in params ? params.recordId : undefined
  if (typeof id !== 'string' || id === '') throw new BadRequest(`${verb} needs a machine id in the path: POST /api/machines/{id}:${verb}`)
  return id
}

/** docketship#3321: how long a probe waits for the agent's reading before the machine reads unreachable. */
const PROBE_TIMEOUT_MS = 10_000

export interface MachineProbe {
  machineId: string
  reachable: boolean
  lastSeenAgeS: number | null
  t3: 'ok' | 'error' | null
  load: number | null
  freeMemMb: number | null
}

const numberOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)

export interface MachinesDeps {
  /** The wait for the agent's reading. Default `PROBE_TIMEOUT_MS`. */
  probeTimeoutMs?: number
}

/** docketship#3154: `POST /api/machines/{id}:revoke` cuts one machine off the agent link. docketship#3321: `POST /api/machines/{id}:probe` asks the agent to report now. */
export class MachinesService {
  constructor(private readonly link: Pick<AgentLink, 'revokeMachine' | 'machineStatus' | 'machineOn' | 'lastSeenAgeS' | 'serves' | 'journeyRunOn'>, private readonly deps: MachinesDeps = {}) {}

  /** Sends the `probe` op to the machine's agent and answers its reading, or `reachable: false` when the agent is not connected, does not answer within the wait, or fails. A machine with no token, connection or time answers 404. */
  async probe(_data: unknown, params: Params): Promise<MachineProbe> {
    const machineId = machineIdOf(params, 'probe')
    const status = await this.link.machineStatus(machineId)
    if (!status.connected && status.tokens === 0 && (await this.link.lastSeenAgeS(machineId)) === null) throw new NotFound(`No machine ${machineId} holds a token, a connection or a time the hub heard from it`)
    const gone = async (): Promise<MachineProbe> => ({ machineId, reachable: false, lastSeenAgeS: await this.link.lastSeenAgeS(machineId), t3: null, load: null, freeMemMb: null })
    if (!status.connected) return gone()
    const reply = await this.link.machineOn(machineId, { op: 'probe' }, this.deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS).catch(() => undefined)
    const reading = reply?.machine
    if (reading === undefined) return gone()
    return { machineId, reachable: true, lastSeenAgeS: await this.link.lastSeenAgeS(machineId), t3: reading.t3 === 'ok' ? 'ok' : 'error', load: numberOrNull(reading.load), freeMemMb: numberOrNull(reading.freeMemMb) }
  }

  /**
   * docketship#4012: `POST /api/machines/{id}:journey` runs one journey of the feature map at one sha on the machine's agent (the `journey-run` command) and answers the run. A machine whose agent is not
   * connected, or whose hello does not name `journey-run`, answers 503 and is sent nothing; a journey the feature map at the sha does not hold answers 404 with the agent's detail.
   */
  async journey(data: unknown, params: Params): Promise<{ ref: string; sha: string; ok: boolean; detail: string; ms: number; buildMs: number }> {
    const machineId = machineIdOf(params, 'journey')
    const parsed = serviceSchemas.machines.journey.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('the body must be {"ref":"<feature>/<name>","sha":"<40 hex>"}', { issues: parsed.error.issues })
    if (!this.link.serves(machineId, 'journey-run')) throw new Unavailable(`The agent of machine ${machineId} does not serve journey-run (it is not connected, or it runs a build that predates the command)`)
    const reply = await this.link.journeyRunOn(machineId, { ref: parsed.data.ref, sha: parsed.data.sha })
    if (reply.journey === undefined) throw new Unavailable(`The agent of machine ${machineId} replied to journey-run without a run`)
    return reply.journey
  }

  /** `GET /api/machines/{id}`: whether the machine's agent is connected and how many tokens are bound to it. A machine with neither answers 404. */
  async get(id: string): Promise<{ machineId: string; connected: boolean; tokens: number }> {
    const status = await this.link.machineStatus(id)
    if (!status.connected && status.tokens === 0) throw new NotFound(`No machine ${id} holds a token or a connection`)
    return { machineId: id, ...status }
  }

  /** Deletes the machine's tokens and ends its connection; the other machines keep theirs. A machine with no token and no connection answers 404. */
  async revoke(_data: unknown, params: Params): Promise<{ machineId: string; tokens: number; disconnected: boolean }> {
    const machineId = machineIdOf(params)
    const result = await this.link.revokeMachine(machineId)
    if (result.tokens === 0 && !result.disconnected) throw new NotFound(`No machine ${machineId} holds a token or a connection`)
    return { machineId, ...result }
  }
}
