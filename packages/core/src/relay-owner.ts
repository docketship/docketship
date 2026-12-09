// docketship#2367: one process holds the relay WebSocket. The hub takes the `relay:owner` lease while it runs a relay client; a bridge on the same state store
// keeps its own relay client closed while that lease is held and connects when it lapses (reqts/hub-relay.md).
import type { DeliverySink, DeliverySource } from '../../../src/ports/deliveries.js'
import type { KeyValue, Leases } from '../../../src/ports/state-store.js'
import { createSyncLease } from './lease.ts'

/** The store key of the relay lease; its value is the hub's holder id. */
export const RELAY_OWNER_KEY = 'relay:owner'

const RELAY_OWNER_TTL_MS = 30_000

/** How often a gated relay client asks whether it may hold the connection. The lease lasts three times as long, so a live hub keeps it. */
export const RELAY_GATE_POLL_MS = 10_000

export interface RelayOwnerLease {
  /** Takes the lease when nobody holds it, or renews it when this holder does; true while this holder owns it. */
  tick(): Promise<boolean>
  /** Gives the lease back when this holder owns it. */
  release(): Promise<void>
}

/**
 * docketship#2501: a renewal that times out (the state store under load) is not an answer. The key was last set for `ttlMs` from the send time of the newest confirmed claim or renewal, so `tick`
 * keeps answering true until that time passes, and each poll tries again inside it. A renewal the store answers false, or a claim that fails, answers false.
 */
export function createRelayOwnerLease({ store, holder, ttlMs = RELAY_OWNER_TTL_MS, now = Date.now }: { store: Leases & KeyValue; holder: string; ttlMs?: number; now?: () => number }): RelayOwnerLease {
  const lease = createSyncLease({ store, key: RELAY_OWNER_KEY, holder, ttlMs })
  let held = false
  let renewedAt = Number.NEGATIVE_INFINITY
  return {
    tick: async () => {
      const sentAt = now()
      if (held) {
        try {
          if (await lease.renew()) {
            renewedAt = sentAt
            return true
          }
        } catch {
          if (now() - renewedAt < ttlMs) return true
          held = false
          return false
        }
      }
      held = await lease.tryAcquire()
      if (held) renewedAt = sentAt
      return held
    },
    release: async () => {
      if (!held) return
      held = false
      await lease.release()
    },
  }
}

export interface GateOptions {
  /** Asked once at connect and then every poll; true opens the wrapped source's connection and false closes it. */
  shouldConnect(): Promise<boolean>
  /** Runs `run` every `ms` until the returned function is called; the bridge and the hub pass `setInterval`, a test steps it by hand. */
  every(run: () => void, ms: number): () => void
  pollMs?: number
  /** Called when the decision changes, and for the first decision (true: connected, false: held back). */
  onChange?(connected: boolean): void
}

/** `source` opened and closed by `shouldConnect`. Nothing connects before the first answer, so two processes never open the relay together at startup. */
export function gateDeliveries(source: DeliverySource, options: GateOptions): DeliverySource {
  return {
    connect(sink: DeliverySink) {
      let stopSource: (() => void) | null = null
      let decided: boolean | null = null
      let closed = false
      let polling = false
      const poll = async (): Promise<void> => {
        if (polling || closed) return
        polling = true
        try {
          const want = await options.shouldConnect().catch(() => false)
          if (closed) return
          if (want && stopSource === null) stopSource = source.connect(sink)
          else if (!want && stopSource !== null) {
            stopSource()
            stopSource = null
          }
          if (decided !== want) {
            decided = want
            options.onChange?.(want)
          }
        } finally {
          polling = false
        }
      }
      void poll()
      const cancel = options.every(() => void poll(), options.pollMs ?? RELAY_GATE_POLL_MS)
      return () => {
        closed = true
        cancel()
        stopSource?.()
        stopSource = null
      }
    },
  }
}
