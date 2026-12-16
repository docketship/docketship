// docketship#225: the hub's use of Claude Haiku to read a card's unstructured thread ask. Each needs-you card built from prose (`extractTargetOf`) is sent once (two calls at a time);
// the typed card is kept by the ask and `buildPageRows` lays it over the card (`withCardExtract`). A failed, refused or timed-out call (or no `ANTHROPIC_API_KEY`) leaves the card as it was,
// logs one warning for the ask, and the ask is tried again after ten minutes.
import { extractKey, extractRequest, extractTargetOf, readCardExtract, type CardExtract, type CardExtractRequest, type ExtractTarget } from '../../../src/core/card-extract.ts'
import type { Row } from '../../../src/core/model.ts'
import type { Owner } from '../../../src/core/owner.ts'
import { errorMessage } from '../../../src/util/errors.ts'

const CONCURRENCY = 2
/** How long a failed ask waits before the next try. */
const RETRY_MS = 10 * 60_000
/** How long one call may run before the card stays as it was. */
const TIMEOUT_MS = 30_000

/** docketship#279: a card also carries the issue's parked questions and why, which the extraction reads as context. */
type Card = Pick<Row, 'key' | 'state' | 'title' | 'presentation'> & { questions?: readonly string[]; why?: string | null }

export interface CardExtractOptions {
  /** One Messages API call (`messages.create`); it throws when the call fails. */
  call: (body: CardExtractRequest) => Promise<unknown>
  now: () => number
  /** Called when a call kept a card, so the next rows compute shows it. */
  onChange?: () => void
  warn: (message: string) => void
  /** The install's owner; the request and the reply name this person as "you" (`secondPerson`). */
  owner?: () => Owner
  timeoutMs?: number
}

export interface CardExtractService {
  /** Starts a call for each needs-you card built from unstructured prose that has no kept card and no recent failure. */
  sync(cards: readonly Card[]): void
  /** The kept card for a target, or undefined. */
  get(target: ExtractTarget): CardExtract | undefined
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

export function createCardExtract(options: CardExtractOptions): CardExtractService {
  const extracts = new Map<string, CardExtract>()
  const failedAt = new Map<string, number>()
  const queued = new Set<string>()
  const queue: Array<{ key: string; target: ExtractTarget; card: string }> = []
  let active = 0
  let idle: Array<() => void> = []
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS

  const pump = (): void => {
    while (active < CONCURRENCY && queue.length > 0) {
      const job = queue.shift()!
      active += 1
      withTimeout(Promise.resolve().then(() => options.call(extractRequest(job.target, options.owner?.()))), timeoutMs)
        .then((message) => {
          extracts.set(job.key, readCardExtract(message, options.owner?.()))
          options.onChange?.()
        })
        .catch((error: unknown) => {
          failedAt.set(job.key, options.now())
          options.warn(`card-extract: Claude failed for ${job.card}, the card stays as it was: ${errorMessage(error)}`)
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
        const target = extractTargetOf(card)
        if (target === undefined) continue
        const key = extractKey(target)
        if (extracts.has(key) || queued.has(key)) continue
        const failed = failedAt.get(key)
        if (failed !== undefined && options.now() - failed < RETRY_MS) continue
        queued.add(key)
        queue.push({ key, target, card: card.key })
      }
      pump()
    },
    get: (target) => extracts.get(extractKey(target)),
    settled: () => (active === 0 && queue.length === 0 ? Promise.resolve() : new Promise<void>((resolve) => idle.push(resolve))),
  }
}
