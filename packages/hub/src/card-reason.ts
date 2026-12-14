// docketship#200: the hub's use of Claude Haiku for the reason and After this sentence of a card whose recommendation the hub drafted. Once TypeSafe kept a pick for a read, the read is sent once (two calls at a time);
// the reason and sentence are kept by the read and `buildPageRows` lays them over the card. No pick sends nothing. A failed, refused or timed-out call (or no `ANTHROPIC_API_KEY`) keeps TypeSafe's wording,
// logs one warning for the read, and the read is tried again after ten minutes.
import { pickKey } from '../../../src/core/recommendation-pick.ts'
import { readReason, reasonRequest, type CardReason, type CardReasonRequest } from '../../../src/core/card-reason.ts'
import type { RecommendationRead, Row } from '../../../src/core/model.ts'
import type { Owner } from '../../../src/core/owner.ts'
import { errorMessage } from '../../../src/util/errors.ts'

const CONCURRENCY = 2
/** How long a failed read waits before the next try. */
const RETRY_MS = 10 * 60_000
/** How long one call may run before the card keeps TypeSafe's wording. */
const TIMEOUT_MS = 30_000

type Card = Pick<Row, 'key' | 'presentation'>

export interface CardReasonOptions {
  /** One Messages API call (`messages.create`); it throws when the call fails. */
  call: (body: CardReasonRequest) => Promise<unknown>
  /** The op TypeSafe kept for a read, or undefined (`createRecommendationPick().get`). */
  pickOf: (read: RecommendationRead) => string | undefined
  now: () => number
  /** Called when a call kept a reason, so the next rows compute shows it. */
  onChange?: () => void
  warn: (message: string) => void
  /** The install's owner; the request and the reply name this person as "you" (`secondPerson`). */
  owner?: () => Owner
  timeoutMs?: number
}

export interface CardReasonService {
  /** Starts a call for each needs-you card whose read has a TypeSafe pick, no kept reason and no recent failure. */
  sync(cards: readonly Card[]): void
  /** The kept reason for a read, or undefined. */
  get(read: RecommendationRead): CardReason | undefined
  settled(): Promise<void>
}

/** The work's result, or a rejection after `ms` (the timer is cleared on either outcome). */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Claude timed out after ${ms} ms`)), ms)
    work.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(errorMessage(error))) },
    )
  })
}

export function createCardReason(options: CardReasonOptions): CardReasonService {
  const reasons = new Map<string, CardReason>()
  const failedAt = new Map<string, number>()
  const queued = new Set<string>()
  const queue: Array<{ key: string; read: RecommendationRead; op: string; card: string }> = []
  let active = 0
  let idle: Array<() => void> = []
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS

  const pump = (): void => {
    while (active < CONCURRENCY && queue.length > 0) {
      const job = queue.shift()!
      active += 1
      const picked = job.read.options.find((o) => o.op === job.op)
      withTimeout(picked === undefined ? Promise.reject(new Error(`the pick ${job.op} is not an option`)) : Promise.resolve().then(() => options.call(reasonRequest(job.read, picked, options.owner?.()))), timeoutMs)
        .then((message) => {
          reasons.set(job.key, readReason(message, options.owner?.()))
          options.onChange?.()
        })
        .catch((error: unknown) => {
          failedAt.set(job.key, options.now())
          options.warn(`card-reason: Claude failed for ${job.card}, the card keeps TypeSafe's wording: ${errorMessage(error)}`)
        })
        .then(() => {
          queued.delete(job.key)
          active -= 1
          pump()
          if (active === 0 && queue.length === 0) {
            const waiting = idle
            idle = []
            for (const done of waiting) done()
          }
        })
    }
  }

  return {
    sync(cards) {
      for (const card of cards) {
        const read = card.presentation.section === 'needs-you' ? card.presentation.decision?.recommendationRead : undefined
        if (read === undefined) continue
        const op = options.pickOf(read)
        if (op === undefined) continue
        const key = pickKey(read)
        if (reasons.has(key) || queued.has(key)) continue
        const failed = failedAt.get(key)
        if (failed !== undefined && options.now() - failed < RETRY_MS) continue
        queued.add(key)
        queue.push({ key, read, op, card: card.key })
      }
      pump()
    },
    get: (read) => reasons.get(pickKey(read)),
    settled: () => (active === 0 && queue.length === 0 ? Promise.resolve() : new Promise<void>((resolve) => idle.push(resolve))),
  }
}
