// docketship#1043 (#961 story 5): the ledger facts that describe a story or PR live in the shared store, so every picker shows the same launch outcome.
// This file holds the schemas of the store's `launch`, `snooze`, `automation`, `adopted` and `sent-model` record sets and the writers the hub's verbs run.
// Every write names its record in the `ledger:changes` log, so a write on one machine derives rows again on all of them.
import { z } from 'zod'
import { attemptOf, type AttemptLaunch } from '../core/attempt-launch.js'
import { AutomationRecordSchema, LaunchRecordSchema, type LaunchRecord, type SnoozeRecord, type SubjectKey, type ThreadLaunch } from '../core/model.js'
import type { StateStore } from '../state/state-store.js'

const LAUNCH_SET = 'launch'
const SNOOZE_SET = 'snooze'
/** docketship#2229: one record per adopted thread, keyed by thread id, the value the subject key. The hub writes it (a bind); every bridge reads it into the snapshot's `adopted`. */
export const ADOPTED_SET = 'adopted'
const CHANGES = 'ledger:changes'
const CHANGES_MAX_LEN = 5000

export const SharedLaunchSchema = LaunchRecordSchema.pick({ threadId: true, subjectKey: true, kind: true, createdAt: true, attempts: true, attemptedAt: true, errorCode: true, errorText: true, dismissedAt: true, autostart: true }).extend({ owner: z.string().min(1), /** docketship#2315: the build id of the hub that recorded a failure, so a later hub of another build retries an `internal` failure once. Absent on a record written before it, and on a bridge's record. */ failedBuild: LaunchRecordSchema.shape.failedBuild, /** docketship#4074: the lesson ids the launch's brief carried. Absent when it carried none. */ lessons: LaunchRecordSchema.shape.lessons, /** docketship#2288: a hub cleanup launch's args (`{ overrides: { cleanup: rows } }`), so the cleanup pick reads the stories it covered. Absent on every other launch. */ args: z.unknown().optional(), /** docketship#2292: the step of an unfinished launch the hub owns, so a row reads `Starting: worktree` before the agent replies. Absent: `worktree`. */ step: LaunchRecordSchema.shape.step.optional(), /** docketship#4405: the id the hub sent the launch under (the agent's `requestId`, T3's command id) and the machine it went to. */ commandId: LaunchRecordSchema.shape.commandId.optional(), machine: LaunchRecordSchema.shape.machine })
/** docketship#2288: one record per accepted autostart `start` launch, keyed by thread id, so the hour's count sees each launch and the machine that ran it. The `launch` set keeps one record per story. */
export const AUTOSTART_LAUNCH_SET = 'autostart-launch'
export const AutostartLaunchSchema = z.object({ threadId: z.string().min(1), subjectKey: z.string().min(1), machine: z.string().min(1), attemptedAt: z.string().min(1) })
export type AutostartLaunch = z.infer<typeof AutostartLaunchSchema>
/** A record older than this no longer counts toward an hourly rate, and is deleted when the next launch is recorded. */
const AUTOSTART_LAUNCH_KEEP_MS = 2 * 3_600_000

/** Records an accepted autostart launch under its thread id and drops records older than `AUTOSTART_LAUNCH_KEEP_MS` before `now`. */
export async function putAutostartLaunch(store: StateStore, launch: AutostartLaunch, now: Date): Promise<void> {
  const cutoff = now.getTime() - AUTOSTART_LAUNCH_KEEP_MS
  const old = Object.entries(await store.getAllRecords(AUTOSTART_LAUNCH_SET)).filter(([, value]) => {
    const parsed = AutostartLaunchSchema.safeParse(value)
    return !parsed.success || Date.parse(parsed.data.attemptedAt) < cutoff
  }).map(([id]) => id)
  if (old.length > 0) await store.deleteRecords(AUTOSTART_LAUNCH_SET, old)
  await store.putRecords(AUTOSTART_LAUNCH_SET, { [launch.threadId]: launch })
}

/** A subject's newest launch as the store holds it; `owner` names the bridge whose picker.db holds the full record. */
export type SharedLaunch = z.infer<typeof SharedLaunchSchema>
export const SharedAutomationSchema = AutomationRecordSchema.extend({ commandId: z.string().min(1) }).passthrough()

/** docketship#2258: one record per thread the bridge sent a model to, keyed by thread id. The hub's budget class reads it to guard the threads a bridge launched, as the bridge guards them from its own `sent_model` table. */
const SENT_MODEL_SET = 'sent-model'
const SentModelSchema = z.object({ instanceId: z.string().min(1), model: z.string().min(1) }).passthrough()

/** The model a bridge published for the thread, or undefined when none is stored or the record does not parse. */
export async function readSharedSentModel(store: Pick<StateStore, 'getRecords'>, threadId: string): Promise<{ instanceId: string; model: string } | undefined> {
  const parsed = SentModelSchema.safeParse((await store.getRecords(SENT_MODEL_SET, [threadId]))[threadId])
  return parsed.success ? { instanceId: parsed.data.instanceId, model: parsed.data.model } : undefined
}

/** Names one record of a shared ledger set in the change log. */
export async function announceLedgerChange(store: StateStore, set: 'launch' | 'snooze' | 'automation' | 'adopted', id: string): Promise<void> {
  await store.append(CHANGES, { set, id }, CHANGES_MAX_LEN)
}

/** docketship#316: one record per launched thread, keyed by thread id. The `launch` set keeps one record per subject, so this set is what still says who started an older thread of the subject. */
export const THREAD_LAUNCH_SET = 'thread-launch'
const ThreadLaunchSchema = LaunchRecordSchema.pick({ threadId: true, subjectKey: true, kind: true, createdAt: true, autostart: true })

/** Records who started a thread. A record of a launch autostart did not press stays: a later autostart launch of the same thread does not make it the hub's own. */
export async function putThreadLaunch(store: Pick<StateStore, 'getRecords' | 'putRecords'>, launch: ThreadLaunch): Promise<void> {
  const { threadId, subjectKey, kind, createdAt, autostart } = launch
  const held = ThreadLaunchSchema.safeParse((await store.getRecords(THREAD_LAUNCH_SET, [threadId]))[threadId])
  if (held.success && (held.data.autostart !== true || autostart === true)) return
  await store.putRecords(THREAD_LAUNCH_SET, { [threadId]: { threadId, subjectKey, kind, createdAt, ...(autostart === undefined ? {} : { autostart }) } })
}

/** Every per-thread launch record that parses. */
export async function readThreadLaunches(store: Pick<StateStore, 'getAllRecords'>): Promise<ThreadLaunch[]> {
  return Object.values(await store.getAllRecords(THREAD_LAUNCH_SET)).flatMap((value) => {
    const parsed = ThreadLaunchSchema.safeParse(value)
    return parsed.success ? [parsed.data] : []
  })
}

export const deleteThreadLaunches = (store: Pick<StateStore, 'deleteRecords'>, threadIds: string[]): Promise<void> => store.deleteRecords(THREAD_LAUNCH_SET, threadIds).then(() => undefined)

/** Puts a subject's newest launch, unless the store holds a newer launch of the subject from another thread. True when written. The bridge's `publishLaunch` and the hub's launch verbs (docketship#2231) both run this rule. */
export async function putSharedLaunch(store: StateStore, shared: SharedLaunch): Promise<boolean> {
  await putThreadLaunch(store, shared)
  const stored = SharedLaunchSchema.safeParse((await store.getRecords(LAUNCH_SET, [shared.subjectKey]))[shared.subjectKey])
  if (stored.success && stored.data.threadId !== shared.threadId && Date.parse(stored.data.createdAt) > Date.parse(shared.createdAt)) return false
  await store.putRecords(LAUNCH_SET, { [shared.subjectKey]: shared })
  return true
}

/** Writes a snooze record. The bridge's `setSnooze` and the hub's `:snooze` verb both run this. */
export const putSharedSnooze = (store: StateStore, snooze: SnoozeRecord): Promise<void> => store.putRecords(SNOOZE_SET, { [snooze.subjectKey]: snooze }).then(() => undefined)

/** Deletes a snooze record. The bridge's `clearSnooze` and the hub's `:unsnooze` verb both run this. */
export const deleteSharedSnooze = (store: StateStore, subjectKey: string): Promise<void> => store.deleteRecords(SNOOZE_SET, [subjectKey]).then(() => undefined)

/** Stamps `dismissedAt` on the store's launch record for `subjectKey` when it is thread `threadId`'s. False when the record is gone or another thread's. */
export async function dismissSharedLaunch(store: StateStore, subjectKey: string, threadId: string, at: string): Promise<boolean> {
  const stored = SharedLaunchSchema.safeParse((await store.getRecords(LAUNCH_SET, [subjectKey]))[subjectKey])
  if (!stored.success || stored.data.threadId !== threadId) return false
  await store.putRecords(LAUNCH_SET, { [subjectKey]: { ...stored.data, dismissedAt: at } })
  return true
}

/** docketship#4213: sets `args.attempt.abandoned` on the store's launch record for attempt `subjectKey` when it is thread `threadId`'s, over the record as the store holds it now. False when the record is gone, another thread's or no attempt's. */
export async function abandonSharedAttempt(store: StateStore, subjectKey: SubjectKey, threadId: string, abandoned: NonNullable<AttemptLaunch['abandoned']>): Promise<boolean> {
  const stored = SharedLaunchSchema.safeParse((await store.getRecords(LAUNCH_SET, [subjectKey]))[subjectKey])
  if (!stored.success || stored.data.threadId !== threadId) return false
  const attempt = attemptOf(stored.data)
  if (attempt === null) return false
  await store.putRecords(LAUNCH_SET, { [subjectKey]: { ...stored.data, args: { ...(typeof stored.data.args === 'object' ? stored.data.args : {}), attempt: { ...attempt, abandoned } } } })
  return true
}

/** Binds a thread to a subject in the shared adopted set. False when the thread already holds a record (the first write wins), as `INSERT OR IGNORE` does in picker.db. */
export async function adoptShared(store: StateStore, threadId: string, subjectKey: string): Promise<boolean> {
  if ((await store.getRecords(ADOPTED_SET, [threadId]))[threadId] !== undefined) return false
  await store.putRecords(ADOPTED_SET, { [threadId]: subjectKey })
  return true
}

/** Deletes a thread's record from the shared adopted set. False when it held none. */
export async function unadoptShared(store: StateStore, threadId: string): Promise<boolean> {
  if ((await store.getRecords(ADOPTED_SET, [threadId]))[threadId] === undefined) return false
  await store.deleteRecords(ADOPTED_SET, [threadId])
  return true
}

/** The thread to subject bindings in an `adopted` record set. A record that is not a non-empty string is skipped. */
export function adoptedOf(records: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [threadId, value] of Object.entries(records)) if (typeof value === 'string' && value !== '') out[threadId] = value
  return out
}

/** The ledger record a foreign launch reads as: no command, branch or args, since those name the other bridge's process. */
function ledgerRecordOf(shared: SharedLaunch): LaunchRecord {
  const { owner: _owner, ...facts } = shared
  return { ...facts, commandId: null, branch: null, args: null, sentAt: null, step: 'worktree' }
}

/**
 * A launch of another bridge as the derive reads it under `foreign` (#2072: the hub's read-only view of the shared store builds the same record).
 * A launch that has not failed reads closed here: it still counts as the subject's newest launch, so an older local failure stops showing, but the reader
 * derives no `starting` or `not-listed` from its own clock. A thread T3 lists binds by its id.
 */
export function foreignLaunchOf(shared: SharedLaunch): LaunchRecord {
  const { machine: _machine, ...record } = ledgerRecordOf(shared)
  const { args: _args, ...rest } = { ...record, dismissedAt: record.errorCode === null ? (record.dismissedAt ?? record.attemptedAt) : record.dismissedAt }
  return rest
}

/** docketship#2292: a launch the hub itself recorded, read as the hub's own launch: it reads Starting from its step and fails by its own clock, where `foreignLaunchOf` reads another bridge's launch closed. */
export function hubLaunchOf(shared: SharedLaunch): LaunchRecord {
  const { args: _args, ...record } = { ...ledgerRecordOf(shared), commandId: shared.commandId ?? null, step: shared.step ?? 'worktree' }
  return shared.args === undefined ? record : { ...record, args: shared.args }
}
