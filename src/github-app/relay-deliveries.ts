// LIVE-7 (#138): startup wiring from `config.relay` (the hosted relay) to the delivery source `cli.ts` and `dev.ts`
// pass to the server as `deliveries`.

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import type { Config } from '../config/config.js'
import { ports } from '../ports/index.js'
import { realClock, type Clock } from '../producer/runtime/clock.js'
import type { DeliverySource } from '../producer/runtime/deliveries.js'
import { createRelaySource, type RelaySocketFactory } from './relay-source.js'
import { renewRelaySession } from './relay-session.js'
import { expandHome } from './setup.js'

import { errorMessage } from '../util/errors.js'
export interface DeliveriesSeams {
  /** Every line the source reports: a missing relay session, a closed socket, a failed renewal. */
  log: (message: string) => void
  /** What a leading `~/` in the paths expands to. Defaults to `os.homedir()`. */
  home?: string
  fetch?: typeof fetch
  clock?: Clock
  /** Builds the relay's WebSocket; defaults to Node's global `WebSocket`. */
  socket?: RelaySocketFactory
}

/** The relay source for `config.relay`, or `undefined` with one line naming `relay-login` when the saved session cannot be read. */
function createRelayDeliveries(relay: NonNullable<Config['relay']>, seams: DeliveriesSeams): DeliverySource | undefined {
  const sessionPath = expandHome(relay.sessionPath, seams.home ?? homedir())
  let session: string
  try {
    session = readFileSync(sessionPath, 'utf8').trim()
    if (session === '') throw new Error('the file is empty')
  } catch (err) {
    const reason = err instanceof Error && 'code' in err && err.code === 'ENOENT' ? 'no such file' : errorMessage(err)
    seams.log(`relay: no usable session at ${sessionPath} (${reason}); run docketship relay-login to sign in`)
    return undefined
  }
  return createRelaySource({
    url: relay.url,
    session,
    log: seams.log,
    ...(seams.clock === undefined ? {} : { clock: seams.clock }),
    ...(seams.socket === undefined ? {} : { socket: seams.socket }),
    // LIVE-7 (#138): the relay holds no refresh token, so a 4401 is answered by refreshing this bridge's own token and
    // trading it for a new session, which is saved in place of the old one.
    renew: () =>
      renewRelaySession({
        relayUrl: relay.url,
        clientId: relay.clientId,
        sessionPath,
        log: seams.log,
        fetch: seams.fetch ?? ports().github.fetch,
        now: () => (seams.clock ?? realClock).now(),
        ...(seams.home === undefined ? {} : { home: seams.home }),
      }),
  })
}

/** The relay source for `config.relay`, or `undefined` when the block is absent or its session cannot be read (one log line names `relay-login`). */
export function createDeliveries(config: Pick<Config, 'relay'>, seams: DeliveriesSeams): DeliverySource | undefined {
  return config.relay === undefined ? undefined : createRelayDeliveries(config.relay, seams)
}
