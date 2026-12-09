// docketship#2306: the delivery loop the hub's settle, budget, GitHub and message runners share (reqts/hub-automation.md).
// First send: take the `effect:` claim, write the record `pending` with `{action, claim}`, re-check `holds()`, send, then record `sent`, or leave it `pending` with `attemptedAt` and an attempt count.
// Resend: wait out `sendBackoff(attempts)`, drop a record spent after `MAX_SEND_ATTEMPTS`, or one whose resend fails with the error the send before it failed with (docketship#4273); a dropped record still spends its rule, because `due()` counts a record of any status; confirm the claim, count the attempt, re-check `holds()`, send.
// What differs between runners (the send itself, the checks before a resend, how a stale claim reads, which rules are exempt from the drop) comes in as parameters and hooks.
import { Conflict } from '@feathersjs/errors'
import { agentCommandFailure, isMachineOffline, type AgentCommandFailure } from './agent-command-error.ts'
import { MAX_SEND_ATTEMPTS, sendBackoff } from '../../../src/core/automation.ts'
import type { AutomationRecord } from '../../../src/core/model.ts'
import type { EffectClaims, EffectRef, HeldClaim } from '../../../src/state/effect-claims.ts'

/** docketship#3232: the agent's `conflict` for a settle of a pinned or Do-not-settle thread (docketship#3231). It names the flag, so the match is on the message; any other `conflict` stays a failed send. */
const PIN_REFUSAL = /\b(pinned|pinnedAt|do[ -]not[ -]settle|autoSettleDisabled(?:At)?)\b/i
export const isPinRefusal = (error: unknown): boolean => error instanceof Conflict && PIN_REFUSAL.test(error.message)

/** A `send` returns this when the lease lapsed inside the send and nothing went out. The record stays `pending`. */
export const LEASE_LOST = Symbol('lease-lost')

/** The claims a runner holds; `release` frees a claim whose record was never written, and is absent from a store that cannot. */
type DeliveryClaims = Pick<EffectClaims, 'claim' | 'confirm'> & Partial<Pick<EffectClaims, 'release'>>

/** What one delivery attempt did, for the journal (docketship#2337). `record` carries the attempt number in `attempts`; `durationMs` is the send's, 0 for a drop. */
export interface DeliveryAttempt {
  id: string
  record: AutomationRecord
  outcome: 'sent' | 'failed' | 'lost' | 'dropped'
  durationMs: number
  error?: string
  /** docketship#4256: the machine, command and wait of a failed send the agent did not answer or was not connected for; absent for any other error. */
  agent?: AgentCommandFailure
  /** docketship#4254: why a `dropped` attempt dropped (`Dropping.reason`); absent for the other outcomes. */
  reason?: string
}

export interface DeliveryDeps {
  /** The shared effect claims; absent or null: no claim is taken and none is confirmed. */
  claims?: DeliveryClaims | null | undefined
  /** True while the store still names this hub the owner of the class. Called right before every send. */
  holds(): Promise<boolean>
  now(): Date
  /** Writes a record under its command id. */
  put(id: string, record: AutomationRecord): Promise<void>
  /** Sets a record's status. `record` is the record as the delivery last wrote it. */
  mark(id: string, status: 'sent' | 'dropped', record: AutomationRecord): Promise<void>
  warn(message: string): void
  /** docketship#2337: called after each send attempt and each drop. A throw or a rejection is warned and changes no delivery result. */
  journal?: ((attempt: DeliveryAttempt) => void | Promise<void>) | undefined
}

/** Calls the journal hook; a failure warns and goes no further. */
async function journaled(deps: DeliveryDeps, attempt: DeliveryAttempt): Promise<void> {
  try {
    await deps.journal?.(attempt)
  } catch (error) {
    deps.warn(`delivery journal: the ${attempt.outcome} attempt ${attempt.id} was not journaled: ${errorText(error)}`)
  }
}

/** The record before the module stamps it: the module adds `at`, `attemptedAt`, `attempts: 1`, `status: 'pending'` and the payload. */
export type RecordBase = Omit<AutomationRecord, 'at' | 'status' | 'attempts' | 'attemptedAt' | 'payload'>

/** The `payload.action` and `payload.event` a record carries; the module adds the claim. */
type PayloadBase = NonNullable<AutomationRecord['payload']>

/** The record as written, and its command id: what a `send` hook reads to name the command and message ids. */
interface Written {
  id: string
  record: AutomationRecord
}

export interface SendHooks<T> {
  /** The effect. A throw is a failed send: the record stays `pending`. Return {@link LEASE_LOST} when the lease lapsed inside it. */
  send(written: Written): Promise<T | typeof LEASE_LOST>
  /** docketship#3232: runs first when a send threw. A reason means the receiver refused the command for good (a pinned thread): the record is marked `dropped` with that one warning, the send is not retried, and `onFailure` does not run. Null: an ordinary failed send. */
  refusal?(error: unknown, written: Written): string | null
  /** Runs after a send threw, with the record as written. The runner warns and arms its own retry timer here. */
  onFailure?(error: unknown, written: Written): Promise<void> | void
  /** Runs after the record is marked `sent`, with what `send` returned (the settle's archive note, the cleanup that follows a settle). */
  afterSent?(value: T, written: Written): Promise<void> | void
}

export type Delivery<T> =
  | { outcome: 'sent'; id: string; value: T }
  | { outcome: 'dropped' }
  | { outcome: 'failed'; id: string; error: unknown; retryAt: number }
  | { outcome: 'lost'; claim: HeldClaim | undefined }
  | { outcome: 'held'; detail: string }
  | { outcome: 'store-down'; detail: string }
  | { outcome: 'skipped'; detail: string }

/** Whether a record that has been sent `attempts` times is spent: `due()` still counts it, and it is not sent again. */
export const isSpent = (attempts: number): boolean => attempts >= MAX_SEND_ATTEMPTS

/** The time (ms) a record that failed its `attempts`-th send may be sent again. */
export const backoffUntil = (now: Date, attempts: number): number => now.getTime() + sendBackoff(attempts)

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** docketship#4273: whether `error` reads as the error the record's previous send failed with. A record whose first send has not failed has no `lastError`, so it never repeats. */
export const repeatsLastError = (record: Pick<AutomationRecord, 'lastError'>, error: unknown): boolean => record.lastError !== undefined && record.lastError === errorText(error)

export interface StartInput<T> extends SendHooks<T> {
  /** The effect to claim; null for a record that carries no claim (budget-stop). */
  effect: EffectRef | null
  /** Runs after the claim and before the record. A reason skips the delivery and frees the claim; {@link LEASE_LOST} ends it as `lost`, the claim freed too. */
  afterClaim?(): Promise<string | null | typeof LEASE_LOST>
  /** Runs after the record is written and before `holds()` and the send. A throw ends the delivery, the record left `pending`. */
  afterRecord?(written: Written): Promise<void>
  /** Builds the record once the claim is held, so an id is made only for a delivery that goes ahead. */
  create(): { id: string; record: RecordBase; payload?: PayloadBase }
  /** Runs when writing the record failed, after the claim is freed. Absent: the error is thrown. */
  onWriteError?(error: unknown, id: string): Delivery<T>
}

async function attempt<T>(deps: DeliveryDeps, written: Written, hooks: SendHooks<T>, held: HeldClaim | undefined, dropOnRepeat: boolean): Promise<Delivery<T>> {
  const { id, record } = written
  // The lease is checked again right before the effect: the claim, the write and the resend's checks all took time.
  if (!(await deps.holds())) return { outcome: 'lost', claim: held }
  let value: T | typeof LEASE_LOST
  const began = deps.now().getTime()
  const took = (): number => Math.max(0, deps.now().getTime() - began)
  try {
    value = await hooks.send(written)
  } catch (error) {
    const refused = hooks.refusal?.(error, written) ?? null
    if (refused !== null) {
      await drop(deps, record, id, { reason: 'refused', warn: refused })
      return { outcome: 'dropped' }
    }
    const text = errorText(error)
    // docketship#5006: a command whose machine is offline is held, not failed: the attempt is not counted and the repeated-error drop does not apply, so the record waits (one backoff at a time) until the machine is back.
    const offline = isMachineOffline(error)
    const kept: AutomationRecord = offline ? { ...record, attempts: Math.max(1, (record.attempts ?? 1) - 1) } : record
    const repeated = !offline && dropOnRepeat && repeatsLastError(record, error)
    // The next resend compares its error with this one. The write comes before `onFailure`, which may drop the record (an undelivered wake) and must not be overwritten.
    if (!repeated) await deps.put(id, { ...kept, lastError: text }).catch((putError: unknown) => deps.warn(`delivery: the failed attempt ${id} did not record its error: ${errorText(putError)}`))
    if (!repeated) await hooks.onFailure?.(error, written)
    const agent = agentCommandFailure(error)
    await journaled(deps, { id, record, outcome: 'failed', durationMs: took(), error: text, ...(agent === undefined ? {} : { agent }) })
    if (repeated) {
      await drop(deps, record, id, { reason: 'repeated-error', error: text, warn: `delivery of ${record.rule} for ${record.threadId} dropped: attempt ${record.attempts ?? 1} failed with the error attempt ${(record.attempts ?? 1) - 1} failed with: ${text}` })
      return { outcome: 'dropped' }
    }
    return { outcome: 'failed', id, error, retryAt: backoffUntil(deps.now(), kept.attempts ?? 1) }
  }
  if (value === LEASE_LOST) {
    await journaled(deps, { id, record, outcome: 'lost', durationMs: took() })
    return { outcome: 'lost', claim: held }
  }
  await journaled(deps, { id, record, outcome: 'sent', durationMs: took() })
  await deps.mark(id, 'sent', record)
  await hooks.afterSent?.(value, written)
  return { outcome: 'sent', id, value }
}

/** The first send of an action: claim, `pending` record with `{action, claim}`, `holds()` again, send. */
export async function startDelivery<T>(deps: DeliveryDeps, input: StartInput<T>): Promise<Delivery<T>> {
  let claim: HeldClaim | undefined
  if (input.effect !== null && deps.claims !== undefined && deps.claims !== null) {
    const claimed = await deps.claims.claim(input.effect)
    if (!claimed.claimed) return claimed.reason === 'held' ? { outcome: 'held', detail: claimed.detail } : { outcome: 'store-down', detail: claimed.detail }
    claim = claimed.claim
  }
  const release = async (): Promise<void> => {
    if (claim !== undefined) await deps.claims?.release?.(claim)
  }
  if (input.afterClaim !== undefined) {
    const reason = await input.afterClaim()
    if (reason !== null) {
      await release()
      return reason === LEASE_LOST ? { outcome: 'lost', claim } : { outcome: 'skipped', detail: reason }
    }
  }
  const { id, record, payload } = input.create()
  const at = deps.now().toISOString()
  const withClaim = payload === undefined ? undefined : { ...payload, ...(claim === undefined ? {} : { claim }) }
  const pending: AutomationRecord = { ...record, at, attemptedAt: at, status: 'pending', attempts: 1, ...(withClaim === undefined ? {} : { payload: withClaim }) }
  try {
    await deps.put(id, pending)
  } catch (error) {
    await release()
    if (input.onWriteError === undefined) throw error
    return input.onWriteError(error, id)
  }
  await input.afterRecord?.({ id, record: pending })
  return attempt(deps, { id, record: pending }, input, claim, false)
}

/** What a hook says about a pending record: send it, leave it for the next pass, or drop it. */
type Verdict = 'go' | 'skip' | { drop: Dropping }

/** The warnings around a drop. `failed` makes a failure to write the drop a warning; absent, the error is thrown. */
interface Dropping {
  /** docketship#4273: the error a `repeated-error` drop repeated; the journal's `delivery.<rule>` event carries it as `output.error`. */
  error?: string
  /** docketship#4254: names the drop path in the journal's `delivery.<rule>` event (`output.reason`), e.g. `claim-lapsed`, `no-longer-due`. A verdict's author states it, so no drop goes unnamed. */
  reason: string
  warn?: string
  failed?: (message: string) => string
}

/** How a claim that cannot be confirmed reads: `stale` (the confirm said so), `held` (another holder took a fresh claim) or `store-down`. */
type FenceStatus = 'stale' | 'held' | 'store-down'

export interface ResendInput<T> extends SendHooks<T> {
  /** The record is never dropped for its attempt count (it keeps its backoff): settle-cancelled, settle-undelivered. */
  exempt?: boolean
  /** docketship#4273: false leaves a repeated error to the caller (a wake settles as undelivered, which persists the recovery before the wake is dropped). Default true; `exempt` also skips the drop. */
  repeatDrop?: boolean
  /** The warnings when the record is spent. Receives the attempt limit. */
  spent?(limit: number): Omit<Dropping, 'reason'>
  /** The effect a record with no held claim claims now. Absent while `claims` is set: no claim is taken. */
  effect?: EffectRef
  /** Checks after `holds()` and before the claim is confirmed (still due, a receipt read, the launch record). */
  before?(): Promise<Verdict>
  /** Checks after the claim is confirmed and before the attempt is counted. */
  after?(): Promise<Verdict>
  /** What a claim that is not this hub's means: a verdict, and the text to warn. `source` says whether a held claim was confirmed or a missing one was taken. */
  fence?(status: FenceStatus, source: 'confirm' | 'claim', record: AutomationRecord): Verdict
  /** The payload the counted record carries, given the claim now held. Absent: the record's payload is kept. */
  payload?(claim: HeldClaim | undefined): AutomationRecord['payload']
}

export type Resend<T> =
  | Delivery<T>
  | { outcome: 'wait'; readyAt: number }
  | { outcome: 'passed' }
  | { outcome: 'stop' }

async function drop(deps: DeliveryDeps, record: AutomationRecord, id: string, how: Dropping): Promise<void> {
  try {
    await deps.mark(id, 'dropped', record)
  } catch (error) {
    if (how.failed === undefined) throw error
    deps.warn(how.failed(errorText(error)))
  }
  if (how.warn !== undefined) deps.warn(how.warn)
  await journaled(deps, { id, record, outcome: 'dropped', durationMs: 0, reason: how.reason, ...(how.error === undefined ? {} : { error: how.error }) })
}

/**
 * One pending record, sent again. `wait` carries the time its backoff ends; `dropped` means it was spent, stale or unclaimable and is now `dropped`; `passed` means a hook left it
 * for the next pass; `stop` means the lease lapsed and the caller ends its loop.
 */
export async function resendDelivery<T>(deps: DeliveryDeps, record: AutomationRecord, id: string, input: ResendInput<T>): Promise<Resend<T>> {
  const attempts = record.attempts ?? 1
  const spent = input.exempt !== true && isSpent(attempts)
  const dropSpent = async (): Promise<Resend<T>> => {
    await drop(deps, record, id, { ...input.spent?.(MAX_SEND_ATTEMPTS), reason: 'spent' })
    return { outcome: 'dropped' }
  }
  if (spent) return dropSpent()
  const readyAt = Date.parse(record.attemptedAt ?? record.at) + sendBackoff(attempts)
  if (readyAt > deps.now().getTime()) return { outcome: 'wait', readyAt }
  if (!(await deps.holds())) return { outcome: 'stop' }
  const settleVerdict = async (verdict: Verdict): Promise<Resend<T> | null> => {
    if (verdict === 'go') return null
    if (verdict === 'skip') return { outcome: 'passed' }
    await drop(deps, record, id, verdict.drop)
    return { outcome: 'dropped' }
  }
  if (input.before !== undefined) {
    const early = await settleVerdict(await input.before())
    if (early !== null) return early
  }
  let claim = record.payload?.claim
  if (deps.claims !== undefined && deps.claims !== null) {
    let status: FenceStatus | 'ok'
    let source: 'confirm' | 'claim'
    if (claim !== undefined) {
      source = 'confirm'
      status = await deps.claims.confirm(claim, { resend: attempts + 1 })
    } else {
      source = 'claim'
      if (input.effect === undefined) status = 'ok'
      else {
        const claimed = await deps.claims.claim(input.effect)
        status = claimed.claimed ? 'ok' : claimed.reason
        if (claimed.claimed) claim = claimed.claim
      }
    }
    if (status !== 'ok') {
      const verdict = input.fence?.(status, source, record) ?? 'skip'
      const out = await settleVerdict(verdict)
      return out ?? { outcome: 'passed' }
    }
  }
  if (input.after !== undefined) {
    const late = await settleVerdict(await input.after())
    if (late !== null) return late
  }
  // The attempt is counted before the send, so a crash mid-send still counts.
  const counted: AutomationRecord = { ...record, attempts: attempts + 1, attemptedAt: deps.now().toISOString(), ...(input.payload === undefined ? {} : { payload: input.payload(claim) }) }
  await deps.put(id, counted)
  return attempt(deps, { id, record: counted }, input, claim, input.exempt !== true && input.repeatDrop !== false)
}
