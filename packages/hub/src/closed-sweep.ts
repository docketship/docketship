// docketship#5286: the hub's reads for the closed-subject sweep (`src/core/closed-sweep.ts`). GitHub is read for candidates only: at most `READS_PER_PASS` states and as many related lists a pass.
// A closed or merged verdict is kept for the hub's life (a reopened issue or PR returns to the open snapshot, which holds the thread). An open one is read again when the row feed
// names the subject, or after `OPEN_AGAIN_MS`; a failed read after `FAILED_AGAIN_MS`. Every failed read holds the thread.
import { carriedPrs, lastPersonPress, OWNER_QUIET_MS, sweepCandidates, sweepRefOf, type SweepCandidate, type SweepInput, type SweepLogEntry, type SweepRef } from '../../../src/core/closed-sweep.ts'
import type { AutomationAction, SubjectKey } from '../../../src/core/model.ts'
import { startedLaunches } from './launch-lists.ts'
import type { HubWorld } from './automation-world.ts'
import { ROW_LOG_CAP } from './rows/shared-row-log.ts'
import { rowLogSubjectOf } from './rows/row-log.ts'

const READS_PER_PASS = 10
const OPEN_AGAIN_MS = 6 * 60 * 60_000
const FAILED_AGAIN_MS = 10 * 60_000

export interface ClosedSweepReads {
  /** The state GitHub gives the subject's issue or PR now. A throw holds the thread. */
  state(subject: SubjectKey, kind: SweepRef['kind'], repo: string, number: number): Promise<'open' | 'closed' | 'merged'>
  /** Every PR that closes the issue (closed ones included), or every story the PR closes (`readRelatedSubjects`). A throw holds the thread. */
  related(subject: SubjectKey, kind: SweepRef['kind'], repo: string, number: number): Promise<readonly SubjectKey[]>
  /** The row log of one log subject. A throw holds the thread; the caller throws for a log it could not read whole. */
  rowLog(logSubject: string): Promise<readonly SweepLogEntry[]>
  /** The threads that hold, or may hold, a pending runtime request. A throw holds every thread. */
  pendingRequests(): Promise<ReadonlySet<string>> | ReadonlySet<string>
}

type SettleClosed = Extract<AutomationAction, { rule: 'settle-closed' }>
type Verdict = { state: 'closed' | 'merged' } | { state: 'open' | 'failed'; again: number }

export function createClosedSweep(reads: ClosedSweepReads, warn: (message: string) => void) {
  const verdicts = new Map<string, Verdict>()
  /** Log subjects with a press too recent to sweep past, by the time it stops holding: the log is not read again before then. */
  const pressed = new Map<string, number>()
  const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))
  /** The related lists read, kept like an open verdict. */
  const lists = new Map<string, { keys: readonly SubjectKey[] | null; again: number }>()

  /** One pass over the candidates of `world`; `fresh` reads the related lists again, as the check right before a send does. */
  function passOver(world: HubWorld, fresh: boolean) {
    const now = world.at.getTime()
    let states = READS_PER_PASS
    let related = READS_PER_PASS
    const left = { more: false }
    /** Whether the issue or PR reads closed or merged: from the held verdict, else from a read while the cap allows one. */
    const isClosed = async ({ subject, kind, repo, number }: SweepRef): Promise<boolean> => {
      const key = subject.toLowerCase()
      let verdict = verdicts.get(key)
      if (verdict === undefined || ('again' in verdict && now >= verdict.again)) {
        if (states === 0) {
          left.more = true
          return false
        }
        states -= 1
        try {
          const state = await reads.state(subject, kind, repo, number)
          verdict = state === 'open' ? { state, again: now + OPEN_AGAIN_MS } : { state }
        } catch (error) {
          warn(`hub settle: the state of ${subject} was not read, its thread stays: ${message(error)}`)
          verdict = { state: 'failed', again: now + FAILED_AGAIN_MS }
        }
        verdicts.set(key, verdict)
      }
      return verdict.state === 'closed' || verdict.state === 'merged'
    }
    /** The related subjects of one ref, or null when they were not listed. */
    const relatedOf = async ({ subject, kind, repo, number }: SweepRef): Promise<readonly SubjectKey[] | null> => {
      const key = subject.toLowerCase()
      const held = lists.get(key)
      // A failed read is held as null: the check before a send reads a listed one again, and waits out a failed one too.
      if (held !== undefined && now < held.again && (!fresh || held.keys === null)) return held.keys
      if (related === 0) {
        left.more = true
        return null
      }
      related -= 1
      try {
        const keys = await reads.related(subject, kind, repo, number)
        lists.set(key, { keys, again: now + OPEN_AGAIN_MS })
        return keys
      } catch (error) {
        warn(`hub settle: the related PRs and stories of ${subject} were not listed, its thread stays: ${message(error)}`)
        lists.set(key, { keys: null, again: now + FAILED_AGAIN_MS })
        return null
      }
    }
    /** True when every ref reads closed, and no subject of the thread's work holds a recent press or a snooze. */
    const proven = async (candidate: SweepCandidate): Promise<boolean> => {
      // The check before a send reads every list again in one pass, so a longer one could never be sent.
      if (candidate.refs.length > READS_PER_PASS) return false
      const more: SubjectKey[] = []
      for (const ref of candidate.refs) if (!(await isClosed(ref))) return false
      for (const ref of candidate.refs) {
        const keys = await relatedOf(ref)
        if (keys === null) return false
        for (const key of keys) {
          const other = sweepRefOf(key)
          if (other === null || (other.kind === 'pr' && !(await isClosed(other)))) return false
          more.push(other.subject)
        }
      }
      let subjects = candidate.check(more)
      const read = new Set<string>()
      // A row log may name a further PR that closed a story: it joins the list, and the walk goes on over it.
      while (subjects !== null) {
        const next = subjects.map(rowLogSubjectOf).find((logSubject) => !read.has(logSubject))
        if (next === undefined) return true
        read.add(next)
        if (now < (pressed.get(next) ?? 0)) return false
        const entries = await reads.rowLog(next)
        const press = lastPersonPress(entries, ROW_LOG_CAP)
        if (press !== null) {
          if (!(now - press >= OWNER_QUIET_MS)) {
            pressed.set(next, press + OWNER_QUIET_MS)
            return false
          }
          if (!candidate.quiet) return false
        }
        for (const key of carriedPrs(entries)) {
          const other = sweepRefOf(key)
          if (other === null || more.some((held) => held.toLowerCase() === other.subject.toLowerCase())) continue
          if (!(await isClosed(other))) return false
          more.push(other.subject)
          subjects = candidate.check(more)
          if (subjects === null) return false
        }
      }
      return false
    }
    return { proven, left }
  }

  return {
    /** The row feed named these subjects, so an open verdict on one is read again. */
    moved(subjects: ReadonlySet<SubjectKey>): void {
      for (const subject of subjects) {
        const key = subject.toLowerCase()
        if (verdicts.get(key)?.state === 'open') verdicts.delete(key)
        lists.delete(key)
      }
    },
    /** The `settle-closed` actions due on `world`, for every thread or for `only`. `more` is true when the read cap left candidates unread. */
    async due(world: HubWorld, rowOf: SweepInput['rowOf'], only?: string): Promise<{ actions: SettleClosed[]; more: boolean }> {
      const threads = only === undefined ? world.threads : world.threads.filter((t) => t.threadId === only)
      const candidates = sweepCandidates({ threads, launches: startedLaunches(world.ledger), adopted: world.ledger.adopted, snoozes: world.ledger.snoozes, automation: world.ledger.automation, github: world.github, rowOf, now: world.at })
      const actions: SettleClosed[] = []
      let pending: ReadonlySet<string> | null = null
      const { proven, left } = passOver(world, only !== undefined)
      for (const candidate of candidates) {
        try {
          if (!(await proven(candidate))) continue
          pending ??= await reads.pendingRequests()
          if (pending.has(candidate.threadId)) continue
        } catch (error) {
          warn(`hub settle: ${candidate.threadId} stays, a read of the closed-subject sweep failed: ${message(error)}`)
          continue
        }
        actions.push({ rule: 'settle-closed', threadId: candidate.threadId, subject: candidate.subject })
      }
      return { actions, more: left.more }
    },
  }
}
