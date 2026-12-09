// docketship#4067: the hub's use of TypeSafe for a thread's own ask. Each distinct ask on a needs-you card is sent once (two calls at a time); the answer is kept by the ask's text and read by `buildPageRows`.
// A failed call, or an answer outside the options, keeps the thread's words as the question, logs the error and counts as no answer; the ask is tried again after ten minutes.
import { askCandidates, readAskRewrite, rewriteRequest, type AskRewrite, type AskRewriteRequest } from '../../../src/core/ask-rewrite.ts'
import type { Row } from '../../../src/core/model.ts'
import { errorMessage } from '../../../src/util/errors.ts'

const CONCURRENCY = 2
/** How long a failed ask waits before the next try. */
const RETRY_MS = 10 * 60_000

type Card = Pick<Row, 'key' | 'presentation'> & { updatedAt?: string | null }

export interface AskRewriteOptions {
  /** One POST of a request body to TypeSafe; it throws when the call fails (`TypeSafe answered 500`). */
  call: (body: AskRewriteRequest) => Promise<unknown>
  now: () => number
  /** Called when a call stored an answer, so the next rows compute shows the picked question. */
  onChange?: () => void
  warn: (message: string) => void
}

export interface AskRewriteService {
  /** Starts a call for each needs-you card whose thread ask has no answer and no recent failure. */
  sync(cards: readonly Card[]): void
  /** The kept answer for a thread's ask, or undefined. */
  get(ask: string): AskRewrite | undefined
  settled(): Promise<void>
}

export function createAskRewrite(options: AskRewriteOptions): AskRewriteService {
  const answers = new Map<string, AskRewrite>()
  const failedAt = new Map<string, number>()
  const queued = new Set<string>()
  const queue: Array<{ ask: string; key: string; askedAt: string }> = []
  let active = 0
  let idle: Array<() => void> = []

  const pump = (): void => {
    while (active < CONCURRENCY && queue.length > 0) {
      const job = queue.shift()!
      active += 1
      const request = rewriteRequest(job.ask, { askedAt: job.askedAt, storyState: 'open' })
      options
        .call(request)
        .then((json) => {
          answers.set(job.ask, readAskRewrite(json, askCandidates(job.ask), job.ask))
          options.onChange?.()
        })
        .catch((error: unknown) => {
          failedAt.set(job.ask, options.now())
          options.warn(`ask-rewrite: TypeSafe failed for ${job.key}, the thread's words stay: ${errorMessage(error)}`)
        })
        .then(() => {
          queued.delete(job.ask)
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
        const ask = card.presentation.section === 'needs-you' ? card.presentation.decision?.threadAsk : undefined
        if (ask === undefined || answers.has(ask) || queued.has(ask)) continue
        const failed = failedAt.get(ask)
        if (failed !== undefined && options.now() - failed < RETRY_MS) continue
        queued.add(ask)
        queue.push({ ask, key: card.key, askedAt: (card.updatedAt ?? '').slice(0, 10) })
      }
      pump()
    },
    get: (ask) => answers.get(ask),
    settled: () => (active === 0 && queue.length === 0 ? Promise.resolve() : new Promise<void>((resolve) => idle.push(resolve))),
  }
}
