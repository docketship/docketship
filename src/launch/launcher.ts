import { randomUUID } from 'node:crypto'
import { ports } from '../ports/index.js'
import { threadIdFor } from './ids.js'
import type { LaunchFailureCode, LaunchKind, LaunchRecord, LaunchStep } from '../core/model.js'
import type { ModelRef } from './follow-up-model.js'
import type { Ledger } from './ledger.js'
import { launchPhase, listedDeadline, type ListedThread } from './phase.js'
import { createRepoLock, type RepoLock } from './repo-lock.js'
import type { T3Shell } from '../t3/client.js'

import { errorMessage } from '../util/errors.js'
/** A definite failure of steps 4 or 5 (reqts/row-lifecycle.md §5.2): the record keeps `code`, and the caller sees `cause`. */
export class LaunchFailure extends Error {
  override name = 'LaunchFailure'

  constructor(
    readonly code: LaunchFailureCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/** #478: how long `recover` waits between reads of T3's shell while the first read after a restart keeps throwing. */
const RECOVER_READ_RETRY_MS = 2_000

/**
 * #627, #1424: what one launch (or retry) shares between its admit, its existing-thread lookup and its attempt: T3's shell, read once.
 * The caller creates it and passes it to `launch` or `retry`; the launcher hands it to `shell`, `findExisting` and the attempt. A call with none reads on its own.
 */
export interface LaunchScope {
  read?: Promise<T3Shell>
}

/** What a button click asks for. `args` is stored on the record so a repeat of steps 4 and 5 can rebuild the launch. */
export interface LaunchPlan {
  kind: LaunchKind
  subjectKey: string
  /** The repo root; the lock key. */
  root: string
  /** The worktree directory the launch uses. */
  dir: string
  branch: string | null
  args: unknown
  /** Start new (#313): launch a new thread beside the subject's current one. Skips `findExisting` and the retry-in-place, not the check for a record still starting. */
  fresh?: boolean
}

interface LaunchOutcome {
  threadId: string
  /** True when no new attempt ran: a current thread answered. */
  existing: boolean
  /** What the attempt returned (the model a fresh launch used); absent when `existing`. */
  result?: unknown
}

/**
 * Steps 4 and 5 of the launch sequence for one kind. Throws `LaunchFailure` for a definite failure; any other throw is an unknown outcome.
 * `sent` stamps the record just before the attempt sends `launchThread`; the listed deadline counts from that instant (#530).
 */
export type AttemptFn = (record: LaunchRecord, timing: AttemptTiming | undefined, sent: () => void, scope?: LaunchScope) => Promise<unknown>

/** #517: what the launcher measured before the attempt began. `recordMs` runs from the click's `launch` call to the ledger insert, so it includes the repo lock wait and the shell read. */
export interface AttemptTiming {
  recordMs: number
}

export interface LauncherDeps {
  ledger: Ledger
  newId?(): string
  now(): string
  /** The threads T3 lists. Throws when T3 cannot be read. */
  shell(scope?: LaunchScope): Promise<ReadonlyMap<string, ListedThread>>
  /** A live thread on the plan's worktree that the ledger has no record of; its id, or undefined. Runs under the repo lock. */
  findExisting(plan: LaunchPlan, scope?: LaunchScope): Promise<string | undefined>
  /** Called after a record is inserted, retried, or given an error, so the store can republish the row. */
  recorded?(record: LaunchRecord): void
  lock?: RepoLock
  /** Waits `ms`; `recover` sleeps between failed shell reads. */
  sleep?(ms: number): Promise<void>
  warn?(message: string): void
}

export interface Launcher {
  /** The attempt for a kind; recovery runs it for a record of that kind. */
  register(kind: LaunchKind, attempt: AttemptFn): void
  /** #554: stores the step a launch attempt is on, under the repo lock of `root`, so it orders with the admit and insert of every other launch in that repo. */
  setStep(root: string, threadId: string, step: LaunchStep): Promise<void>
  /** #835: stores the model a launch sent T3 for `threadId`, so a later follow-up overrides only a model the bridge set. */
  setSentModel(threadId: string, model: ModelRef): void
  /** Steps 1 to 6. The first caller for a subject awaits its attempt; a caller that finds a current thread gets it back with `existing: true`. */
  launch(plan: LaunchPlan, scope?: LaunchScope): Promise<LaunchOutcome>
  /**
   * Retry (reqts/row-lifecycle.md §5.2): repeats the attempt on the subject's failed record in place, under the lock of `root`. A record that
   * is not failed answers its thread with `existing: true`. Throws when the subject has no launch record.
   * docketship#1929: `option` is the subject's current row; it replaces the stored option and the stored overrides stay. Without it the attempt
   * rebuilds from the stored option alone.
   */
  retry(subjectKey: string, root: string, scope?: LaunchScope, option?: unknown): Promise<LaunchOutcome>
  /**
   * Repeats the attempt, with the same ids, for every record that has no error and that T3 has not listed within the listed deadline.
   * A shell read that throws is retried until the last such record's deadline passes (#478); then one line is logged and each record stays as it is.
   */
  recover(): Promise<void>
}

export function createLauncher(deps: LauncherDeps): Launcher {
  const newId = deps.newId ?? randomUUID
  const lock = deps.lock ?? createRepoLock()
  const warn = deps.warn ?? ((message: string) => console.warn(message))
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const attempts = new Map<LaunchKind, AttemptFn>()
  const recorded = (record: LaunchRecord | undefined): void => {
    if (record !== undefined) deps.recorded?.(record)
  }

  async function attempt(record: LaunchRecord, timing?: AttemptTiming, scope?: LaunchScope): Promise<unknown> {
    const run = attempts.get(record.kind)
    if (run === undefined) throw new Error(`no launcher is registered for kind ${record.kind}`)
    try {
      const sent = (): void => {
        deps.ledger.markSent(record.threadId, deps.now())
        recorded(deps.ledger.get(record.threadId))
      }
      return await run(record, timing, sent, scope)
    } catch (error) {
      if (error instanceof LaunchFailure) {
        deps.ledger.setLaunchError(record.threadId, error.code, error.message)
        recorded(deps.ledger.get(record.threadId))
        throw error.cause ?? error
      }
      // An unknown outcome (timeout, dropped socket) records nothing: the thread may still land, and the same ids reach it.
      throw error
    }
  }

  return {
    register(kind, run) {
      attempts.set(kind, run)
    },

    async setStep(root, threadId, step) {
      await lock.run(root, async () => {
        deps.ledger.setStep(threadId, step)
        recorded(deps.ledger.get(threadId))
      })
    },

    setSentModel(threadId, model) {
      deps.ledger.setSentModel(threadId, model)
    },

    async launch(plan, scope) {
      const requested = ports().clock.now()
      let record: LaunchRecord | undefined
      let existingThread: string | undefined
      await lock.run(plan.root, async () => {
        // #517: both reads wait on T3, so they run together. A click on a row already starting leaves the second read unused; its failure is dropped with it.
        const existingRead = plan.fresh === true ? undefined : deps.findExisting(plan, scope)
        existingRead?.catch(() => undefined)
        const shell = await deps.shell(scope)
        const now = deps.now()
        const current = deps.ledger.latest(plan.subjectKey)
        const phase = current === undefined ? undefined : launchPhase(current, shell, Date.parse(now))
        // A fresh plan launches beside a thread T3 lists (an unsettled one whose run ended), but a newest record T3 has not listed yet is a
        // launch that already won this lock, so it is answered. A fresh plan skips `findExisting` only.
        if (current !== undefined && phase?.kind === 'starting' && (plan.fresh !== true || !phase.listed)) {
          existingThread = current.threadId
          return
        }
        const found = await existingRead
        if (found !== undefined) {
          if (deps.ledger.get(found) === undefined) deps.ledger.adopt(found, plan.subjectKey, now)
          recorded(deps.ledger.get(found))
          existingThread = found
          return
        }
        if (plan.fresh !== true && current !== undefined && phase?.kind === 'failed' && current.kind === plan.kind && current.commandId !== null) {
          // Retry in place. After not-listed the command id stays, so a thread that lands late comes back as the same thread.
          const commandId = phase.code === 'not-listed' ? current.commandId : newId()
          record = deps.ledger.retryLaunch(current.threadId, { commandId, args: plan.args, at: now })
        } else {
          record = deps.ledger.insertLaunch({
            threadId: threadIdFor(plan.subjectKey, newId()),
            subjectKey: plan.subjectKey,
            kind: plan.kind,
            commandId: newId(),
            branch: plan.branch,
            args: plan.args,
            at: now,
          })
        }
        recorded(record)
      })
      if (existingThread !== undefined) return { threadId: existingThread, existing: true }
      if (record === undefined) throw new Error('launch recorded nothing')
      const result = await attempt(record, { recordMs: ports().clock.now() - requested }, scope)
      return { threadId: record.threadId, existing: false, result }
    },

    async retry(subjectKey, root, scope, option) {
      const requested = ports().clock.now()
      let record: LaunchRecord | undefined
      let existingThread: string | undefined
      await lock.run(root, async () => {
        const shell = await deps.shell(scope)
        const now = deps.now()
        const current = deps.ledger.latest(subjectKey)
        if (current === undefined) throw new Error(`no launch record for ${subjectKey}`)
        const phase = launchPhase(current, shell, Date.parse(now))
        if (phase.kind !== 'failed' || current.commandId === null) {
          existingThread = current.threadId
          return
        }
        // After not-listed the command id stays, so a thread that lands late comes back as the same thread; T3 replays a rejected one.
        const commandId = phase.code === 'not-listed' ? current.commandId : newId()
        const stored = typeof current.args === 'object' && current.args !== null ? current.args : {}
        record = deps.ledger.retryLaunch(current.threadId, { commandId, ...(option === undefined ? {} : { args: { ...stored, option } }), at: now })
        recorded(record)
      })
      if (existingThread !== undefined) return { threadId: existingThread, existing: true }
      if (record === undefined) throw new Error('retry recorded nothing')
      const result = await attempt(record, { recordMs: ports().clock.now() - requested }, scope)
      return { threadId: record.threadId, existing: false, result }
    },

    async recover() {
      const pending = [...deps.ledger.currents().values()].filter((record) => record.kind !== 'adopted' && record.errorCode === null)
      const lastDeadlineMs = Math.max(...pending.map((record) => listedDeadline(record)))
      let shell: ReadonlyMap<string, ListedThread>
      for (;;) {
        if (Date.parse(deps.now()) >= lastDeadlineMs) return
        try {
          shell = await deps.shell()
          break
        } catch (error) {
          if (Date.parse(deps.now()) + RECOVER_READ_RETRY_MS >= lastDeadlineMs) {
            warn(`launch recovery could not read T3's shell before the listed deadline: ${errorMessage(error)}`)
            return
          }
          await sleep(RECOVER_READ_RETRY_MS)
        }
      }
      const nowMs = Date.parse(deps.now())
      for (const record of deps.ledger.currents().values()) {
        if (record.kind === 'adopted' || record.errorCode !== null || shell.has(record.threadId)) continue
        if (nowMs >= listedDeadline(record)) continue
        try {
          await attempt(record)
        } catch (error) {
          warn(`launch recovery for thread ${record.threadId} failed: ${errorMessage(error)}`)
        }
      }
    },
  }
}
