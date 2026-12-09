// docketship#5123 (reqts/hub-relay.md "Health"): the relay's live state, built from what its delivery source tells the sink. `connected` without a reason is
// a `ready` frame; with a reason the connection closed. A quiet repo sends no delivery for days, so only a close reads `down`.

import type { DeliverySink } from '../producer/runtime/deliveries.js'

export interface RelayHealth {
  /** False on a hub that runs no relay client. */
  configured: boolean
  /** `off`: no relay configured. `down`: configured and not connected. */
  status: 'off' | 'down' | 'up'
  connected: boolean
  /** When the current connection's first `ready` frame arrived; null while not connected. */
  connectedAt: string | null
  /** The last delivery since the hub started; a close keeps it. */
  lastDeliveryAt: string | null
  /** Deliveries received since the hub started, replays included. */
  deliveries: number
  /** The repos the current connection covers. */
  repos: string[]
  /** The session file the relay client signs in with. */
  sessionPath: string | null
  /** Why a configured relay is not connected; null while it is, and on a hub with no relay. */
  reason: string | null
}

const NOT_YET = 'the relay has not connected since the hub started'

export function createRelayHealth({ configured, sessionPath, now }: { configured: boolean; sessionPath: string | null; now: () => number }) {
  let connectedAt: string | null = null
  let lastDeliveryAt: string | null = null
  let deliveries = 0
  let repos: string[] = []
  let reason: string | null = configured ? NOT_YET : null
  const stamp = (): string => new Date(now()).toISOString()

  const connected: DeliverySink['connected'] = (covered, info) => {
    repos = [...covered]
    reason = info?.reason ?? null
    connectedAt = reason === null ? (connectedAt ?? stamp()) : null
  }
  const delivery = (): void => {
    lastDeliveryAt = stamp()
    deliveries += 1
  }
  return {
    connected,
    delivery,
    /** `sink`, with each signal recorded before it is passed on, so a read that the sink triggers already sees it. */
    watch(sink: DeliverySink): DeliverySink {
      return {
        connected: (covered, info) => {
          connected(covered, info)
          sink.connected(covered, info)
        },
        delivery: (given) => {
          delivery()
          sink.delivery(given)
        },
      }
    },
    status(): RelayHealth {
      const up = configured && connectedAt !== null
      return { configured, status: !configured ? 'off' : up ? 'up' : 'down', connected: up, connectedAt, lastDeliveryAt, deliveries, repos: [...repos], sessionPath, reason }
    },
  }
}
