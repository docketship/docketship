// docketship#61 / #182: the hub's use of TypeSafe for a card with no written recommendation. Each distinct read (the card's question, why and options, the thread's last message, the PR body) is sent once (two calls at a time);
// the picked op is kept by the read and `buildPageRows` lays it over the card. A failed or timed-out call, an answer outside the options or a pick below its thresholds leaves the card with no recommendation:
// the failure is logged and counts as no pick; a failed read is tried again after ten minutes.
import { readInsight, type CardInsight } from '../../../src/core/card-insight.ts'
import { pickKey, pickRequest, readPick, type RecommendationPickRequest } from '../../../src/core/recommendation-pick.ts'
import type { RecommendationRead, Row } from '../../../src/core/model.ts'
import { errorMessage } from '../../../src/util/errors.ts'

const CONCURRENCY = 2
/** How long a failed read waits before the next try. */
const RETRY_MS = 10 * 60_000
/** How long one call may run before the card keeps no recommendation. */
const TIMEOUT_MS = 20_000

type Card = Pick<Row, 'key' | 'presentation'>

export interface RecommendationPickOptions {
  /** One POST of a request body to TypeSafe; it throws when the call fails (`TypeSafe answered 500`). */
  call: (body: RecommendationPickRequest) => Promise<unknown>
  now: () => number
  /** Called when a call kept a pick, so the next rows compute shows it. */
  onChange?: () => void
  warn: (message: string) => void
  timeoutMs?: number
}

export interface RecommendationPickService {
  /** Starts a call for each needs-you card whose drafted recommendation has no pick and no recent failure. */
  sync(cards: readonly Card[]): void
  /** The kept op for a read, or undefined (no call finished, it failed, or the pick was below its thresholds). */
  get(read: RecommendationRead): string | undefined
  /** docketship#184: the card's changes, risk and after the same call answered, or undefined when no field was kept (no call finished, or it failed). */
  insight(read: RecommendationRead): CardInsight | undefined
  settled(): Promise<void>
}

/** The work's result, or a rejection after `ms` (the timer is cleared on either outcome, so no timer outlives the call). */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`TypeSafe timed out after ${ms} ms`)), ms)
    work.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(errorMessage(error))) },
    )
  })
}

export function createRecommendationPick(options: RecommendationPickOptions): RecommendationPickService {
  /** A key present with `null` is a read TypeSafe answered below its thresholds: it is kept, not asked again. */
  const picks = new Map<string, string | null>()
  const insights = new Map<string, CardInsight>()
  const failedAt = new Map<string, number>()
  const queued = new Set<string>()
  const queue: Array<{ key: string; read: RecommendationRead; card: string }> = []
  let active = 0
  let idle: Array<() => void> = []
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS

  const pump = (): void => {
    while (active < CONCURRENCY && queue.length > 0) {
      const job = queue.shift()!
      active += 1
      withTimeout(options.call(pickRequest(job.read)), timeoutMs)
        .then((json) => {
          // The insight reads first and never throws, so a response whose option answer is bad still keeps the insight fields it carries.
          const insight = readInsight(json, job.read)
          const kept = Object.keys(insight).length > 0
          if (kept) insights.set(job.key, insight)
          let op: string | null
          try { op = readPick(json, job.read) } catch (error) { if (kept) options.onChange?.(); throw error }
          picks.set(job.key, op)
          if (op !== null || kept) options.onChange?.()
        })
        .catch((error: unknown) => {
          failedAt.set(job.key, options.now())
          options.warn(`recommendation-pick: TypeSafe failed for ${job.card}, the card shows no recommendation: ${errorMessage(error)}`)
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
        const key = pickKey(read)
        if (picks.has(key) || queued.has(key)) continue
        const failed = failedAt.get(key)
        if (failed !== undefined && options.now() - failed < RETRY_MS) continue
        queued.add(key)
        queue.push({ key, read, card: card.key })
      }
      pump()
    },
    get: (read) => picks.get(pickKey(read)) ?? undefined,
    insight: (read) => insights.get(pickKey(read)),
    settled: () => (active === 0 && queue.length === 0 ? Promise.resolve() : new Promise<void>((resolve) => idle.push(resolve))),
  }
}
