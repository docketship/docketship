// docketship#1071: a launch, wake, merge, fix or settle runs only after its bridge claims `effect:<subject>:<kind>:<instance>` in the shared
// store, so two bridges never both run one effect. The claim carries the store's fencing epoch; a later write with a stale epoch is rejected.
// A bridge whose store calls fail or time out claims nothing, so it runs no effect, and `storeDown()` names the failure for the page.
// docketship#1911: the first call after a restart can be slow or hit `Connection is closed` while the store is up, so that one failure is forgiven.
import type { FencedClaim, KeyValue, Leases } from './state-store.js'

import { errorMessage } from '../util/errors.js'
/** `check` is a done-check run (docketship#1083), which posts a commit status. `file` is a recurring entry's story filing (docketship#4090). */
type EffectKind = 'launch' | 'wake' | 'merge' | 'fix' | 'settle' | 'check' | 'file' | 'report'

/** One run of an effect: `instance` tells two runs of one kind on one subject apart (a press id, a head sha, a thread and its event). */
export interface EffectRef {
  subject: string
  kind: EffectKind
  instance: string
}

/** The effect of an action's record: both bridges and the hub's settle runner name one action alike (`effect:<subject>:<kind>:<thread>:<rule>:<key>:<value>:<head>`). */
export function effectRefOf(subject: string, kind: EffectKind, record: { threadId: string; rule: string; key: string | null; value: string | null }, head = ''): EffectRef {
  return { subject, kind, instance: [record.threadId, record.rule, record.key ?? '', record.value ?? '', head].join(':') }
}

/** A claim this bridge holds: its store key and the epoch the store granted. */
export interface HeldClaim {
  key: string
  epoch: number
}

type ClaimResult = { claimed: true; claim: HeldClaim } | { claimed: false; reason: 'held' | 'store-down'; detail: string }

/**
 * docketship#2610: a claim as the store holds it now. `stuck` is true when this hub owns the claim, nothing confirmed it, and it is older than the in-flight ttl
 * (or carries no grant time, as a claim written before `FencedClaim.at` existed), for an effect that confirms (a done-check keeps its 24 h ttl without a confirm on purpose).
 */
export interface ClaimInspection {
  effect: EffectRef
  key: string
  holder: string
  epoch: number
  /** Milliseconds since the grant; null for a claim with no grant time. */
  ageMs: number | null
  confirmed: boolean
  ours: boolean
  stuck: boolean
  /** Frees this claim with its epoch, so a later grant is never freed. */
  release(): Promise<void>
}

type RunResult<T> = { ran: true; value: T } | { ran: false; reason: 'held' | 'store-down'; detail: string }

/** Why the store counts as down, and since when (ISO). */
interface StoreDown {
  reason: string
  since: string
}

export interface EffectClaims {
  /**
   * Claims `effect` for this bridge. `held` when a bridge (this one included) already claimed it within the claim ttl; `store-down` when the store call failed.
   * The claim lives `inFlightMs` (10 minutes by default) until `confirm` marks the effect done; `ttlMs` here gives an effect that runs longer its own in-flight ttl.
   */
  claim(effect: EffectRef, options?: { ttlMs?: number }): Promise<ClaimResult>
  /** Saves `state` in a claim this bridge holds and restarts its ttl at the done ttl (24 hours by default). `stale` when the claim lapsed or another grant replaced it. */
  confirm(claim: HeldClaim, state: unknown): Promise<'ok' | 'stale' | 'store-down'>
  /** Frees a claim this bridge holds, so the next attempt from any bridge can claim it. A failure warns and keeps the claim for `retryReleases`. */
  release(claim: HeldClaim): Promise<void>
  /** Tries again each release that failed. A release that works logs once; a claim that lapsed or moved to another grant is dropped silently. Call it once per pass. */
  retryReleases(): Promise<void>
  /** Claims `effect`, runs `work`, and records it done in the claim. A `work` that throws frees the claim and rethrows. */
  run<T>(effect: EffectRef, work: () => Promise<T>): Promise<RunResult<T>>
  /** docketship#2610: the claim the store holds on `effect` now, or null when there is none (or the read failed). */
  inspect(effect: EffectRef): Promise<ClaimInspection | null>
  /** Null while the last store call answered; otherwise why it did not. */
  storeDown(): StoreDown | null
  /** One cheap store read that updates `storeDown()`. */
  probe(): Promise<void>
}

export interface EffectClaimsOptions {
  store: Leases & Pick<KeyValue, 'get'>
  /** This bridge's holder id, saved in each claim it takes. */
  holder: string
  warn(message: string): void
  now: () => Date
  /** How long one store call may take before it counts as failed; default 5000 ms. */
  callMs?: number
  /** How long a confirmed claim holds its effect. Default 24 hours: a finished run stays claimed that long, so a bridge that comes back does not run it again. */
  ttlMs?: number
  /** How long a claim holds its effect before `confirm`. Default 10 minutes, and never more than `ttlMs`: a claim whose release failed frees itself in minutes, not a day. */
  inFlightMs?: number
  /** Called when `storeDown()` changes between null and not null. */
  onChange?(): void
  /**
   * docketship#2610: called when `claim` finds the effect held by a stuck claim of this hub (`ClaimInspection.stuck`). It returns true after it freed the claim; `claim` then asks the store once more,
   * so the caller that met the held claim takes it in the same call. False or a throw leaves the claim held.
   */
  onHeld?(claim: ClaimInspection): Promise<boolean>
  /** Which holder ids count as this hub (the github runner's `hub-<host>` and the row writes' `hub:<host>` are one hub). Default: `holder`. */
  sameHolder?(holder: string): boolean
}

const DAY_MS = 24 * 3_600_000
/** How long a claim with no confirm counts as an effect in flight; past it, `ClaimInspection.stuck` reads true for this hub's own claim. */
export const IN_FLIGHT_MS = 10 * 60_000

/** The store key of `effect`: `effect:<subject in lower case>:<kind>:<instance>`. */
export function effectKey(effect: EffectRef): string {
  return `effect:${effect.subject.toLowerCase()}:${effect.kind}:${effect.instance}`
}

export function createEffectClaims({ store, holder, warn, now, callMs = 5000, ttlMs = DAY_MS, inFlightMs = IN_FLIGHT_MS, onChange, onHeld, sameHolder = (other) => other === holder }: EffectClaimsOptions): EffectClaims {
  let down: StoreDown | null = null
  // Releases that failed, by store key: `retryReleases` tries them again. The fencing epoch makes a late retry safe, since it frees nothing a later grant holds.
  const unreleased = new Map<string, HeldClaim>()
  // True until a call answers or one failure is forgiven. The failed call still rejects, so its effect waits for the next attempt; only the banner waits.
  let coldStart = true
  const mark = (next: StoreDown | null): void => {
    const changed = (down === null) !== (next === null)
    down = next === null ? null : (down ?? next)
    if (changed) onChange?.()
  }
  /** Runs one store call; a rejection or a call slower than `callMs` marks the store down and rethrows. The first failure of a cold start only rethrows. */
  const call = async <T>(work: Promise<T>, what: string): Promise<T> => {
    let timer: NodeJS.Timeout | undefined
    let answered = false
    const tracked = work.then((value) => { answered = true; return value }, (err: unknown) => { answered = true; throw err })
    try {
      // A bridge whose loop was blocked past `callMs` runs this timer before it reads a reply already waiting on the socket. The timer
      // yields once (`setImmediate` runs after the poll phase that reads the reply) and rejects only if the call is still unanswered.
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => setImmediate(() => { if (!answered) reject(new Error(`${what} timed out after ${callMs} ms`)) }), callMs)
      })
      const result = await Promise.race([tracked, timedOut])
      coldStart = false
      mark(null)
      return result
    } catch (err) {
      if (coldStart) coldStart = false
      else mark({ reason: errorMessage(err), since: now().toISOString() })
      throw err
    } finally {
      clearTimeout(timer)
    }
  }
  /** The claim on `effect` as the store holds it; null when absent, unreadable or not a fenced claim. */
  const inspect = async (effect: EffectRef): Promise<ClaimInspection | null> => {
    const key = effectKey(effect)
    let value: unknown
    try {
      value = await call(store.get(key), `inspect ${key}`)
    } catch {
      return null
    }
    if (typeof value !== 'object' || value === null) return null
    const held = value as Partial<FencedClaim>
    if (typeof held.holder !== 'string' || typeof held.epoch !== 'number') return null
    const epoch = held.epoch
    const ageMs = typeof held.at === 'number' ? now().getTime() - held.at : null
    const confirmed = held.state !== undefined
    const ours = sameHolder(held.holder)
    return {
      effect, key, holder: held.holder, epoch, ageMs, confirmed, ours,
      stuck: ours && !confirmed && effect.kind !== 'check' && (ageMs === null || ageMs > inFlightMs),
      release: () => claims.release({ key, epoch }),
    }
  }
  const claims: EffectClaims = {
    async claim(effect, options) {
      const key = effectKey(effect)
      const take = (): Promise<number | null> => call(store.claimFenced(key, holder, Math.min(options?.ttlMs ?? inFlightMs, ttlMs)), `claim ${key}`)
      let epoch: number | null
      try {
        epoch = await take()
        if (epoch === null && onHeld !== undefined) {
          const found = await inspect(effect)
          if (found?.stuck === true && (await onHeld(found).catch((err: unknown) => (warn(`[effects] repairing the stuck claim ${key} failed: ${errorMessage(err)}`), false)))) epoch = await take()
        }
      } catch (err) {
        return { claimed: false, reason: 'store-down', detail: `the shared state store did not answer the claim on ${key}: ${errorMessage(err)}` }
      }
      if (epoch === null) return { claimed: false, reason: 'held', detail: `${key} is already claimed` }
      return { claimed: true, claim: { key, epoch } }
    },
    inspect,
    async confirm(claim, state) {
      try {
        return (await call(store.writeFenced(claim.key, claim.epoch, state, ttlMs), `confirm ${claim.key}`)) ? 'ok' : 'stale'
      } catch {
        return 'store-down'
      }
    },
    async release(claim) {
      try {
        await call(store.releaseFenced(claim.key, claim.epoch), `release ${claim.key}`)
      } catch (err) {
        unreleased.set(claim.key, claim)
        warn(`[effects] releasing ${claim.key} failed, it is retried on the next pass and frees itself when its claim lapses: ${errorMessage(err)}`)
      }
    },
    async retryReleases() {
      for (const claim of [...unreleased.values()]) {
        try {
          const freed = await call(store.releaseFenced(claim.key, claim.epoch), `release ${claim.key}`)
          unreleased.delete(claim.key)
          if (freed) warn(`[effects] ${claim.key} released after an earlier release failed`)
        } catch {
          // Still failing: the claim stays listed, and the next pass tries again.
        }
      }
    },
    async run(effect, work) {
      const claimed = await claims.claim(effect)
      if (!claimed.claimed) return { ran: false, reason: claimed.reason, detail: claimed.detail }
      let value
      try {
        value = await work()
      } catch (err) {
        await claims.release(claimed.claim)
        throw err
      }
      const confirmed = await claims.confirm(claimed.claim, { done: now().toISOString() })
      if (confirmed !== 'ok') warn(`[effects] ${claimed.claim.key} ran, but its done mark was not saved (${confirmed})`)
      return { ran: true, value }
    },
    storeDown: () => down,
    async probe() {
      await call(store.get(effectKey({ subject: 'probe', kind: 'launch', instance: holder })), 'store probe').catch(() => undefined)
    },
  }
  return claims
}
