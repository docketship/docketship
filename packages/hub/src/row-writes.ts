// docketship#2229: the hub's writes to the state the bridges share. Each method calls the bridge's own writer (shared-ledger.ts, shared-start-queue.ts,
// seen-store.ts, row-log.ts) over a store that `writableSets` scopes to the sets and logs that method owns; every other key stays read-only.
import { Conflict } from '@feathersjs/errors'
import type { ActionBody } from '../../../src/core/action-request.ts'
import type { AttemptLaunch } from '../../../src/core/attempt-launch.ts'
import type { Row, SnoozeRecord, SubjectKey } from '../../../src/core/model.ts'
import { createEffectClaims, type ClaimInspection, type EffectClaims } from '../../../src/state/effect-claims.ts'
import { isThisHub } from './claim-stuck.ts'
import { abandonSharedAttempt, adoptShared, announceLedgerChange, deleteSharedSnooze, dismissSharedLaunch, putAutostartLaunch, putSharedLaunch, putSharedSnooze, THREAD_LAUNCH_SET, unadoptShared, AUTOSTART_LAUNCH_SET, type AutostartLaunch, type SharedLaunch } from '../../../src/launch/shared-ledger.ts'
import { announceQueueChange, deleteQueuedPress, putQueuedPress, queuedBodyOf, restampQueuedPress, topStampOf } from '../../../src/launch/shared-start-queue.ts'
import type { SeenKind, SeenSnapshot } from '../../../src/page/seen-model.ts'
import { createSeenStore, SEEN_SET } from '../../../src/state/seen-store.ts'
import { createRowLog, type AutomationAttempt, type ActionAttempt, type Cause, type CauseScope, type RowLogEntry } from './rows/row-log.ts'
import { createNodeRowLogArchive } from './rows/row-log-archive.ts'
import { ROW_LOG_AUTOMATION_SET, ROW_LOG_SNAPSHOT_SET, ROW_LOG_SUBJECT_SET, ROW_LOG_TRANSITION_SET } from './rows/shared-row-log.ts'
import { PREFS_LOG, PREFS_LOG_MAX_LEN, PREFS_SET } from '../../../src/state/shared-prefs.ts'
import { createFollowedRecords } from '../../../src/state/followed-records.ts'
import { START_QUEUE_SET } from '../../../src/launch/shared-start-queue.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import { DISABLED_REPOS_KEY, nextDisabledValue, parseDisabledRepos } from '../../../src/state/prefs-store.ts'
import { repoOffAtKey } from '../../../src/util/pref-keys.ts'
import { z } from 'zod'
import { writableSets } from './ledger-sync.ts'
import { LAUNCH_COMMAND_TIMEOUT_MS } from './agent-link.ts'

export type { SeenKind, SeenSnapshot }

/**
 * The sets and logs the hub writes: the ledger's `snooze`, `launch` and `adopted` sets with their change log, the start queue with its log, the viewers' `seen` set, the bridges' `prefs` set with its change log (docketship#2359),
 * and the row log: its action attempts, and its core transitions with the snapshot and last-transition sets and the one-minute claim a transition takes (`rowlog:claim:<digest>`, set and, after a failed append, deleted).
 */
const WRITABLE_SETS = ['snooze', 'launch', 'adopted', AUTOSTART_LAUNCH_SET, THREAD_LAUNCH_SET, START_QUEUE_SET, SEEN_SET, ROW_LOG_SUBJECT_SET, ROW_LOG_SNAPSHOT_SET, ROW_LOG_TRANSITION_SET, ROW_LOG_AUTOMATION_SET, PREFS_SET]
const WRITABLE_LEASES = ['start-queue:claim:*', 'effect:*']
const ROW_LOG_STREAMS = ['rowlog:action:*', 'rowlog:core:*', 'rowlog:automation:*', 'rowlog-autostarts:*']
const WRITABLE_LOGS = ['ledger:changes', 'start-queue:changes', `${SEEN_SET}:changes`, ...ROW_LOG_STREAMS, PREFS_LOG]
const WRITABLE_TRANSITION_CLAIMS = ['rowlog:claim:*']

/** The ledger and queue verbs of `rows/{id}` (docketship#2229); `allowCommands` gates each. */
export const ROW_LEDGER_VERBS: readonly string[] = ['snooze', 'unsnooze', 'dismiss', 'bind', 'cancel', 'move-to-top']

/**
 * STL-12: the row log's side of the hub's writes. A hub builds it with or without `allowCommands`: the log records every story change, and only the press handlers (the rest of `RowWrites`) need commands on.
 */
export interface RowLogWrites {
  /** Appends an action attempt to the row's log and resolves the entry the log then holds last. */
  recordAttempt(logSubject: string, attempt: ActionAttempt): Promise<RowLogEntry | undefined>
  /** The row log's `observeCore`: each row whose core snapshot differs from the last one logged gets a `transition` entry. The hub's one row log takes it; `start()` loads the saved snapshots first, so a restart logs no phantom change. */
  observeCore(rows: readonly Row[]): void
  /** docketship#3915 change 8: the row log's `automation` layer: appends one attempt of an automation rule on a subject key (`story:`, `epic:`, `pr:`, `hand:`). A write never throws. */
  recordAutomation(subject: SubjectKey, attempt: AutomationAttempt, at?: string): void
  /** STL-3: the row log's `noteCause`: an event that may cause a change the next `observeCore` call sees. A transition entry then lists it as a candidate cause. `recordAttempt` notes an accepted press itself. */
  noteCause(scope: CauseScope, cause: Cause): void
  /** STL-6: archives a completed check run as one `ci` entry under its PR's subject, at its completion time. The row log's archive holds it and the shared store does not; with no `rowLogArchiveDir` it writes nothing. */
  recordCheck(subject: string, entry: Record<string, unknown>, at: string): void
  /**
   * STL-3: notes an owner press as a candidate cause when the press starts, at the row log's clock. The hub's derive sees a verb's write before `recordAttempt` runs, so the note waits there first;
   * `recordAttempt` then keeps it for an accepted or fallback press and withdraws it for a refused or failed one.
   */
  notePress(subject: string, press: { requestId: string; op: string }): void
  /** Loads the row log's saved snapshots. */
  start(): Promise<void>
  /** Writes the transitions the last derive queued to the store. */
  stop(): Promise<void>
}

export interface RowWrites extends RowLogWrites {
  setSnooze(subject: string, until: string | null, fingerprint: string): Promise<void>
  clearSnooze(subject: string): Promise<void>
  /** Dismisses the subject's stored launch when it is thread `threadId`'s. False when the store holds no such launch. */
  dismissLaunch(subject: string, threadId: string, at: string): Promise<boolean>
  /** docketship#4213: stores `abandoned` on the attempt's stored launch record when it is thread `threadId`'s. False when the store holds no such attempt launch. */
  abandonAttempt(subject: SubjectKey, threadId: string, abandoned: NonNullable<AttemptLaunch['abandoned']>): Promise<boolean>
  /** Binds the thread in the shared `adopted` set. False when the thread already holds a record. */
  adopt(threadId: string, subject: string): Promise<boolean>
  /** Deletes a thread's shared `adopted` record. False when it held none. */
  unadopt(threadId: string): Promise<boolean>
  /**
   * Removes the subject's queued press, holding its `start-queue:claim:<key>` lease across the delete as a bridge's drain does. False when none is queued; throws a Conflict when another holder has the claim
   * (the press is being launched) and when the press is still queued after the delete.
   */
  cancel(subject: string): Promise<boolean>
  /** Stamps the subject's queued press before every other. False when none is queued. */
  moveToTop(subject: string): Promise<boolean>
  /** docketship#2231: queues a press in the shared start queue under the hub's owner id, stamped now. A bridge adopts it when it sees no presence key for that owner. */
  queuePress(subject: string, body: ActionBody): Promise<void>
  /** docketship#2231: the body of the press queued for `subject`, or undefined. */
  queuedPress(subject: string): Promise<ActionBody | undefined>
  /**
   * docketship#2231: runs `work` while the hub holds `start-queue:claim:<subject>` as a bridge's drain does, then removes the subject's queued press when `takePress` is true.
   * Throws a Conflict, running nothing, when another holder has the claim (the press is being launched).
   */
  withPressClaim<T>(subject: string, work: () => Promise<T>, takePress: boolean): Promise<T>
  /** docketship#2231: writes the subject's newest launch to the shared `launch` set under the hub's owner id. False when a newer launch of another thread holds the subject. */
  putLaunch(launch: Omit<SharedLaunch, 'owner'>): Promise<boolean>
  /** docketship#2288: records one accepted autostart `start` launch with the machine that ran it, so the hour's count sees each launch. */
  putAutostartLaunch(launch: AutostartLaunch): Promise<void>
  /** docketship#2231: one-run claims (`effect:<subject>:launch:press:<requestId>`), the same ones a bridge takes for a press. */
  effects: EffectClaims
  seen: {
    read(login: string): SeenSnapshot
    write(login: string, kind: SeenKind, entries: Record<string, string | null>): Promise<void>
  }
  /** docketship#2359: the bridges' shared prefs. `set` writes the `{ value }` record of the `prefs` set, then names the key in `prefs:changes` so each bridge reloads it. */
  prefs: {
    set(key: string, value: string): Promise<void>
    /** docketship#2360: removes the key's record (a Settings card's reset) and names the key in `prefs:changes`. */
    delete(key: string): Promise<void>
  }
  /** docketship#2362: turns a repo on or off in the shared `repos:disabled` pref and names the key in `prefs:changes`, as a bridge's `setRepoEnabled` does. `remind`: an autostart repo switched off raises the card that offers to turn it back on. */
  setRepoEnabled(repo: string, enabled: boolean, remind?: boolean): Promise<void>
  /** Loads the `seen` set and follows it, so a viewer's record written by a bridge reads here, and the row log's saved snapshots. */
  start(): Promise<void>
  stop(): Promise<void>
}

/** How long the hub's claim on a press lasts: a minute more than a launch's two steps at the launch wait (docketship#5321). The holder releases it when the launch ends. */
const CLAIM_TTL_MS = 2 * LAUNCH_COMMAND_TIMEOUT_MS + 60_000

export interface RowWritesDeps {
  /** The shared store, unprefixed and writable; `createRowWrites` scopes it. */
  store: StateStore
  now: () => Date
  warn: (message: string) => void
  /** The host name that marks the row log entries the hub writes. */
  host: string
  /** STL-4: the directory the row log's daily `<day>.jsonl` archive goes to, beside the store's capped streams. Absent: the log keeps no archive. */
  rowLogArchiveDir?: string
  /** docketship#4095: told of each core transition the row log writes. */
  onTransition?: (subject: string, after: Record<string, unknown>, at: string) => void
  /** docketship#4209: told of the subjects each derive's rows name. */
  onObserved?: (present: ReadonlySet<string>, at: string, snapshots: ReadonlyMap<string, Record<string, unknown>>) => void
  /** docketship#2610: the repair for a stuck effect claim of this hub (`claimStuckHook`), passed to the effect claims. Read at call time, so a caller may set it after it builds this object. */
  onHeld?: (claim: ClaimInspection) => Promise<boolean>
}

/** The row log over `store` (already scoped by `writableSets`) and its methods. */
function rowLogOver(store: StateStore, deps: Pick<RowWritesDeps, 'now' | 'warn' | 'host' | 'rowLogArchiveDir' | 'onTransition' | 'onObserved'>): RowLogWrites {
  const log = createRowLog(store, () => deps.now().toISOString(), deps.host, deps.rowLogArchiveDir === undefined ? undefined : createNodeRowLogArchive(deps.rowLogArchiveDir, deps.warn), deps.onTransition, deps.onObserved)
  return {
    async recordAttempt(logSubject, attempt) {
      log.recordAction(logSubject, attempt)
      await log.flush()
      return (await log.read(logSubject)).at(-1)
    },
    observeCore: (rows) => log.observeCore(rows),
    recordAutomation: (subject, attempt, at) => log.recordAutomation(subject, attempt, at),
    noteCause: (scope, cause) => log.noteCause(scope, cause),
    recordCheck: (subject, entry, at) => log.recordCheck(subject, entry, at),
    notePress: (subject, press) => log.noteCause({ subject }, { kind: 'op', ref: press.requestId, at: log.now(), detail: press.op }),
    start: () => log.start(),
    // A transition queued by the last derive reaches the store before the hub closes it.
    stop: () => log.flush(),
  }
}

/** STL-12: the row log alone, for a hub started without `--allow-commands`. Its store scope holds only the row log's sets, streams and transition claims, so the ledger, queue and prefs stay read-only. */
export function createRowLogWrites(deps: Pick<RowWritesDeps, 'store' | 'now' | 'warn' | 'host' | 'rowLogArchiveDir' | 'onTransition' | 'onObserved'>): RowLogWrites {
  return rowLogOver(writableSets(deps.store, [ROW_LOG_SUBJECT_SET, ROW_LOG_SNAPSHOT_SET, ROW_LOG_TRANSITION_SET, ROW_LOG_AUTOMATION_SET], ROW_LOG_STREAMS, [], WRITABLE_TRANSITION_CLAIMS, WRITABLE_TRANSITION_CLAIMS), deps)
}

export function createRowWrites(deps: RowWritesDeps): RowWrites {
  const holder = `hub:${deps.host}`
  const store = writableSets(deps.store, WRITABLE_SETS, WRITABLE_LOGS, WRITABLE_LEASES, WRITABLE_TRANSITION_CLAIMS, WRITABLE_TRANSITION_CLAIMS)
  const iso = (): string => deps.now().toISOString()
  const seenRecords = createFollowedRecords({ store, set: SEEN_SET, warn: deps.warn })
  const seen = createSeenStore(seenRecords, iso)
  const rowLog = rowLogOver(store, deps)
  const effects = createEffectClaims({ store, holder, warn: deps.warn, now: deps.now, sameHolder: (other) => isThisHub(other, deps.host), onHeld: async (claim) => (await deps.onHeld?.(claim)) ?? false })
  return {
    effects,
    async setRepoEnabled(repo, enabled, remind = false) {
      const held = z.object({ value: z.string() }).safeParse((await store.getRecords(PREFS_SET, [DISABLED_REPOS_KEY]))[DISABLED_REPOS_KEY])
      const wasOff = parseDisabledRepos(held.success ? held.data.value : undefined).includes(repo.toLowerCase())
      // docketship#4304: the instant a repo went off by the unreadable-repo banner, for the needs card of an autostart repo left off; a press that changes nothing keeps the first instant.
      // A press of the repo's own switch clears it: the owner meant it, so no card asks to undo it.
      const offAt = enabled || !remind ? '' : wasOff ? undefined : iso()
      await store.putRecords(PREFS_SET, {
        [DISABLED_REPOS_KEY]: { value: nextDisabledValue(held.success ? held.data.value : undefined, repo, enabled) },
        ...(offAt === undefined ? {} : { [repoOffAtKey(repo)]: { value: offAt } }),
      })
      await store.append(PREFS_LOG, { key: DISABLED_REPOS_KEY }, PREFS_LOG_MAX_LEN)
    },
    async setSnooze(subject, until, fingerprint) {
      const snooze: SnoozeRecord = { subjectKey: subject, until, fingerprint }
      await putSharedSnooze(store, snooze)
      await announceLedgerChange(store, 'snooze', subject)
    },
    async clearSnooze(subject) {
      await deleteSharedSnooze(store, subject)
      await announceLedgerChange(store, 'snooze', subject)
    },
    async dismissLaunch(subject, threadId, at) {
      if (!(await dismissSharedLaunch(store, subject, threadId, at))) return false
      await announceLedgerChange(store, 'launch', subject)
      return true
    },
    async abandonAttempt(subject, threadId, abandoned) {
      if (!(await abandonSharedAttempt(store, subject, threadId, abandoned))) return false
      await announceLedgerChange(store, 'launch', subject)
      return true
    },
    async adopt(threadId, subject) {
      if (!(await adoptShared(store, threadId, subject))) return false
      await announceLedgerChange(store, 'adopted', threadId)
      return true
    },
    async unadopt(threadId) {
      if (!(await unadoptShared(store, threadId))) return false
      await announceLedgerChange(store, 'adopted', threadId)
      return true
    },
    async cancel(subject) {
      const claim = `start-queue:claim:${subject}`
      if (!(await store.claimLease(claim, holder, CLAIM_TTL_MS))) throw new Conflict(`${subject} is being launched, so its queued Start cannot be cancelled`)
      try {
        if ((await store.getRecords(START_QUEUE_SET, [subject]))[subject] === undefined) return false
        await deleteQueuedPress(store, subject)
        await announceQueueChange(store, subject)
        // A cancel reports success only when the press is gone.
        if ((await store.getRecords(START_QUEUE_SET, [subject]))[subject] !== undefined) throw new Conflict(`${subject} is still queued after the cancel`)
        return true
      } finally {
        await store.releaseLease(claim, holder)
      }
    },
    async moveToTop(subject) {
      const records = await store.getAllRecords(START_QUEUE_SET)
      if (records[subject] === undefined) return false
      const stamp = topStampOf(records, subject)
      if (stamp !== null) {
        await restampQueuedPress(store, subject, stamp)
        await announceQueueChange(store, subject)
      }
      return true
    },
    async queuePress(subject, body) {
      await putQueuedPress(store, subject, body, holder, deps.now().getTime())
      await announceQueueChange(store, subject)
    },
    queuedPress: (subject) => queuedBodyOf(store, subject),
    async withPressClaim(subject, work, takePress) {
      const claim = `start-queue:claim:${subject}`
      if (!(await store.claimLease(claim, holder, CLAIM_TTL_MS))) throw new Conflict(`${subject} is being launched, so its queued Start cannot be launched now`)
      try {
        const value = await work()
        if (takePress && (await store.getRecords(START_QUEUE_SET, [subject]))[subject] !== undefined) {
          await deleteQueuedPress(store, subject)
          await announceQueueChange(store, subject)
        }
        return value
      } finally {
        await store.releaseLease(claim, holder)
      }
    },
    async putLaunch(launch) {
      if (!(await putSharedLaunch(store, { ...launch, owner: holder }))) return false
      await announceLedgerChange(store, 'launch', launch.subjectKey)
      return true
    },
    putAutostartLaunch: (launch) => putAutostartLaunch(store, launch, deps.now()),
    seen: {
      read: (login) => seen.read(login),
      write: async (login, kind, entries) => {
        seen.write(login, kind, entries)
        await seenRecords.flush()
      },
    },
    prefs: {
      async set(key, value) {
        await store.putRecords(PREFS_SET, { [key]: { value } })
        await store.append(PREFS_LOG, { key }, PREFS_LOG_MAX_LEN)
      },
      async delete(key) {
        await store.deleteRecords(PREFS_SET, [key])
        await store.append(PREFS_LOG, { key }, PREFS_LOG_MAX_LEN)
      },
    },
    ...rowLog,
    start: async () => void (await Promise.all([seenRecords.start(), rowLog.start()])),
    stop: async () => {
      await rowLog.stop()
      await seenRecords.stop()
    },
  }
}
