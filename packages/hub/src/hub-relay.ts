// docketship#2367: the hub's relay client. It connects by default when the hub's own session file exists, and holds the connection only while it owns the `relay:owner` lease.
import { homedir } from 'node:os'
import { existsSync } from 'node:fs'
import { HUB_RELAY_SESSION_PATH, type Config } from '../../../src/config/config.js'
import { createDeliveries, type DeliveriesSeams } from '../../../src/github-app/relay-deliveries.js'
import { expandHome } from '../../../src/github-app/setup.js'
import type { DeliverySource } from '../../../src/producer/runtime/deliveries.js'
import type { KeyValue, Leases } from '../../../src/state/state-store.js'
import { RELAY_GATE_POLL_MS, createRelayOwnerLease, gateDeliveries, type RelayOwnerLease } from '../../core/src/relay-owner.ts'
import type { HubServeCliOptions } from './cli.ts'

export { HUB_RELAY_SESSION_PATH }

export interface HubRelayOptions {
  options: Pick<HubServeCliOptions, 'relay' | 'noRelay' | 'relaySession'>
  config: Pick<Config, 'relay'>
  store: Leases & KeyValue
  holder: string
  log: (message: string) => void
  logError: (message: string) => void
  /** Where the hub's session file is looked for when no `--relay-session` names one. Defaults to `HUB_RELAY_SESSION_PATH`. */
  defaultSessionPath?: string
  home?: string
  fetch?: DeliveriesSeams['fetch']
  clock?: DeliveriesSeams['clock']
  socket?: DeliveriesSeams['socket']
  /** Runs `run` every `ms`; defaults to `setInterval`. */
  every?: (run: () => void, ms: number) => () => void
}

export type HubRelay =
  | { kind: 'off' }
  /** An explicit `--relay` or `--relay-session` that cannot be honoured; the hub exits 2. */
  | { kind: 'error' }
  | { kind: 'on'; source: DeliverySource; lease: RelayOwnerLease; sessionPath: string }

const intervalEvery = (run: () => void, ms: number): (() => void) => {
  const timer = setInterval(run, ms)
  return () => clearInterval(timer)
}

/**
 * The relay source `hub serve` passes to the hub. No flag: on when `config.relay` exists and the session file at the default path does, off (with one log line naming the path and
 * `docketship hub relay-login`) otherwise. `--relay` and `--relay-session` ask for it and fail when it cannot start; `--no-relay` turns it off.
 */
export function hubRelaySource(o: HubRelayOptions): HubRelay {
  const home = o.home ?? homedir()
  const defaultPath = o.defaultSessionPath ?? HUB_RELAY_SESSION_PATH
  const explicit = o.options.relay || o.options.relaySession !== undefined
  if (o.options.noRelay) {
    o.log('relay: off (--no-relay); the mirror refreshes by backfill every 15 minutes')
    return { kind: 'off' }
  }
  const sessionPath = o.options.relaySession === undefined || o.options.relaySession === '' ? defaultPath : o.options.relaySession
  if (o.config.relay === undefined) {
    if (explicit) {
      o.logError('--relay needs a `relay` block in the config (url and clientId)')
      return { kind: 'error' }
    }
    o.log('relay: off (the config has no relay block); the mirror refreshes by backfill every 15 minutes')
    return { kind: 'off' }
  }
  if (expandHome(sessionPath, home) === expandHome(o.config.relay.sessionPath, home)) {
    o.logError(`--relay-session ${sessionPath} is the bridge's own session file; give the hub a separate one`)
    return { kind: 'error' }
  }
  if (!existsSync(expandHome(sessionPath, home))) {
    const message = `relay: no hub relay session at ${sessionPath}; run \`docketship hub relay-login\` to connect the hub to the relay`
    if (explicit) {
      o.logError(message)
      return { kind: 'error' }
    }
    o.log(`${message} (the mirror refreshes by backfill every 15 minutes until then)`)
    return { kind: 'off' }
  }
  const inner = createDeliveries({ relay: { ...o.config.relay, sessionPath } }, {
    log: o.log,
    home,
    ...(o.fetch === undefined ? {} : { fetch: o.fetch }),
    ...(o.clock === undefined ? {} : { clock: o.clock }),
    ...(o.socket === undefined ? {} : { socket: o.socket }),
  })
  if (inner === undefined) return explicit ? { kind: 'error' } : { kind: 'off' }
  const lease = createRelayOwnerLease({ store: o.store, holder: o.holder })
  const source = gateDeliveries(inner, {
    shouldConnect: () => lease.tick(),
    every: o.every ?? intervalEvery,
    pollMs: RELAY_GATE_POLL_MS,
    onChange: (connected) => o.log(connected ? `relay: the hub holds the relay (session ${sessionPath})` : 'relay: another process holds relay:owner; the hub keeps its relay client closed and checks again'),
  })
  return { kind: 'on', source, lease, sessionPath }
}
