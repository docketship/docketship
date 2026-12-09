// docketship#2292: every verb of `rows/{id}` leaves one `action` attempt in the row's log, as the bridge's autostart tick does (src/app/action-log.ts `logAction`): the op,
// the press's request id and fields (strings cut by `logArgs`), who pressed, the row as it read when the press arrived, the outcome and the HTTP status the press answered, and the thread a launch started.
import { randomUUID } from 'node:crypto'
import type { Params } from '@feathersjs/feathers'
import { logArgs, rowLogSubjectOf, type ActionAttempt } from './rows/row-log.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { VerbAttempt } from './journal-writers.ts'
import type { RowWrites } from './row-writes.ts'

type Verb = (data: unknown, params: Params) => Promise<PageRow>

export interface ActionLogDeps {
  writes: RowWrites | undefined
  /** The row as the page reads it, by percent-encoded key. */
  get(id: string): Promise<PageRow>
  newId?: () => string
  log?: ((message: string) => void) | undefined
  /** docketship#2337: writes the journal event of a verb or launch; called once per press, after the row log entry. It never throws. */
  journal?: ((attempt: VerbAttempt) => Promise<void>) | undefined
}

const rowAtClickOf = (row: PageRow): NonNullable<ActionAttempt['rowAtClick']> => ({ section: row.presentation.section, label: row.presentation.label, actions: row.presentation.actions.map((a) => a.op) })

/** The HTTP status of a thrown error: a Feathers error carries its own `code`; anything else is a 500. */
const statusOf = (error: unknown): number => {
  const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code: unknown }).code : undefined
  return typeof code === 'number' ? code : 500
}

/** Wraps `verb` so the press it carries is logged once, whether it is answered, refused or fails. A log write that fails warns and never changes the answer. */
export const withActionLog = (deps: ActionLogDeps, op: string, verb: Verb): Verb => async (data, params) => {
  const writes = deps.writes
  const id: unknown = params !== undefined && 'recordId' in params ? params.recordId : undefined
  if ((writes === undefined && deps.journal === undefined) || typeof id !== 'string' || id === '') return verb(data, params)
  const started = performance.now()
  const body: Record<string, unknown> = typeof data === 'object' && data !== null ? { ...(data as Record<string, unknown>) } : {}
  const rowAtClick = await deps.get(id).then(rowAtClickOf, () => undefined)
  const requestId = typeof body.requestId === 'string' ? body.requestId : (deps.newId ?? randomUUID)()
  const { requestId: _requestId, op: _op, ...rest } = body
  // STL-3: the press is a candidate cause of the transition its write makes, and the hub's derive can see that write before the attempt below is recorded.
  try {
    writes?.notePress(rowLogSubjectOf(decodeURIComponent(id)), { requestId, op })
  } catch (error) {
    deps.log?.(`row log: press ${op} on ${id} not noted as a cause: ${errorMessage(error)}`)
  }
  const record = async (attempt: Pick<ActionAttempt, 'outcome' | 'httpStatus'> & Partial<Pick<ActionAttempt, 'resultThreadId' | 'reason' | 'error'>>): Promise<void> => {
    const key = decodeURIComponent(id)
    const entry: ActionAttempt = {
      op, requestId, actor: body.autostart === true ? 'autostart' : 'james', durationMs: Math.round(performance.now() - started),
      ...(rowAtClick === undefined ? {} : { rowAtClick }), args: logArgs(rest), ...attempt,
    }
    try {
      await writes?.recordAttempt(rowLogSubjectOf(key), entry)
    } catch (error) {
      deps.log?.(`row log: action ${op} on ${id} not logged: ${errorMessage(error)}`)
    }
    await deps.journal?.({ op, subject: key, requestId, actor: entry.actor, args: entry.args ?? {}, durationMs: entry.durationMs, outcome: entry.outcome === 'fallback' ? 'accepted' : entry.outcome, httpStatus: entry.httpStatus, resultThreadId: entry.resultThreadId, reason: entry.reason, error: entry.error })
  }
  try {
    const result = await verb(data, params)
    const launched = (result as { launch?: { threadId?: unknown } }).launch?.threadId
    await record({ outcome: 'accepted', httpStatus: typeof launched === 'string' ? 202 : 200, ...(typeof launched === 'string' ? { resultThreadId: launched } : {}) })
    return result
  } catch (error) {
    const httpStatus = statusOf(error)
    await record(httpStatus === 409 ? { outcome: 'refused', httpStatus, reason: errorMessage(error) } : { outcome: 'failed', httpStatus, error: errorMessage(error) })
    throw error
  }
}

/** docketship#2475: the most completed presses `withAnsweredRequests` remembers; the bridge's route cache held 1000 too (src/app/action-log.ts `ANSWERED_REQUESTS_CAP`). */
const ANSWERED_REQUESTS_CAP = 1000

/**
 * Wraps `verb` so a press that carries a `requestId` and completes is remembered by row and request id, and a repeat of it gets the first answer with no second
 * effect and no second log entry (`withActionLog` goes inside this wrapper). A press at the same time as the first waits for it. A refused or failed press is forgotten, so its retry runs and logs
 * again. Memory only: a hub restart forgets it. The launch verbs and `approve` are wrapped too: their own dedupe answers the repeat, and this wrapper keeps the repeat out of the log.
 */
export const withAnsweredRequests = (answered: Map<string, Promise<PageRow | null>>, verb: Verb): Verb => async (data, params) => {
  const id: unknown = params !== undefined && 'recordId' in params ? params.recordId : undefined
  const requestId: unknown = typeof data === 'object' && data !== null ? (data as { requestId?: unknown }).requestId : undefined
  if (typeof id !== 'string' || id === '' || typeof requestId !== 'string') return verb(data, params)
  const key = JSON.stringify([id.toLowerCase(), requestId])
  const earlier = answered.get(key)
  if (earlier !== undefined) {
    const first = await earlier
    if (first !== null) return first
  }
  const attempt = verb(data, params)
  const stored = attempt.then((row): PageRow | null => row, (): PageRow | null => null)
  answered.set(key, stored)
  if (answered.size > ANSWERED_REQUESTS_CAP) answered.delete(answered.keys().next().value as string)
  try {
    return await attempt
  } catch (error) {
    if (answered.get(key) === stored) answered.delete(key)
    throw error
  }
}
