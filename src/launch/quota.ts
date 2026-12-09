// docketship#817: the bridge's reaction to a provider quota error. Pure: it reads the rows and the automation records and writes nothing.
import type { AutomationRecord, Row, SubjectKey } from '../core/model.js'
import { storedDecisionOf } from '../core/attempt-group.js'
import { threadRowsOf } from '../core/automation.js'
import { blockedLanes, laneOfInstance, PROBE_AFTER_MS, type LaneEvent } from '../model-select/quota.js'
import type { Lane } from '../model-select/types.js'

/** A story, epic or PR row, or one attempt of a story, is relaunched after a quota failure at most this many times. */
const MAX_QUOTA_RELAUNCHES = 3

/** docketship#4672: the value a `quota-relaunch` record takes when the launch verb refused before it started anything; the pick no longer counts it. */
export const QUOTA_RELAUNCH_REFUSED = 'refused'

const isLane = (value: string | null): value is Lane => value === 'claude' || value === 'openrouter'

/**
 * The lane events the `quota-lane` and `lane-ok` records hold. docketship#3803: a claude `quota-lane` record whose thread also has a
 * `quota-instance` record blocks that account, not the lane, so it is left out here; `effectiveBlockedLanes` adds the lane block back
 * when every known Claude account is blocked. A record with no instance record (stored before #3803) still blocks the lane.
 */
export function laneEventsOf(automation: readonly AutomationRecord[]): LaneEvent[] {
  const events: LaneEvent[] = []
  const perAccount = new Set(automation.filter((r) => r.rule === 'quota-instance').map((r) => r.threadId))
  for (const r of automation) {
    if (!isLane(r.key)) continue
    if (r.rule === 'quota-lane' && r.key === 'claude' && perAccount.has(r.threadId)) continue
    if (r.rule === 'quota-lane') events.push({ lane: r.key, kind: 'quota', at: r.at, resetAt: r.value })
    else if (r.rule === 'lane-ok') events.push({ lane: r.key, kind: 'ok', at: r.at, resetAt: null })
  }
  return events
}

/** docketship#3803: the Claude account instances a quota error blocked at `now`, each with the instant its block ends (its reset, else one probe hour after the error). */
export function blockedInstances(automation: readonly AutomationRecord[], now: Date): Map<string, string> {
  const newest = new Map<string, AutomationRecord>()
  for (const r of automation) {
    if (r.rule !== 'quota-instance' || r.key === null) continue
    const held = newest.get(r.key)
    if (held === undefined || Date.parse(r.at) >= Date.parse(held.at)) newest.set(r.key, r)
  }
  const out = new Map<string, string>()
  for (const [instanceId, r] of newest) {
    const until = r.value !== null && !Number.isNaN(Date.parse(r.value)) ? Date.parse(r.value) : Date.parse(r.at) + PROBE_AFTER_MS
    if (until > now.getTime()) out.set(instanceId, new Date(until).toISOString())
  }
  return out
}

/**
 * The lanes blocked at `now`: the lane events, plus the claude lane when `claudeInstances` is non-empty and every one of them is blocked
 * (it reopens with the earliest account). With no known instances, any blocked account counts as the lane blocked, as before #3803.
 */
export function effectiveBlockedLanes(automation: readonly AutomationRecord[], now: Date, claudeInstances: readonly string[] = []): ReturnType<typeof blockedLanes> {
  const blocked = blockedLanes(laneEventsOf(automation), now)
  if (blocked.claude !== undefined) return blocked
  const accounts = blockedInstances(automation, now)
  if (accounts.size === 0) return blocked
  const untils = claudeInstances.length === 0 ? [...accounts.values()] : claudeInstances.map((id) => accounts.get(id))
  if (untils.some((u) => u === undefined)) return blocked
  return { ...blocked, claude: { until: (untils as string[]).reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b)) } }
}

/**
 * docketship#4673: whether a launch may pick `instanceId` at `now`. A Claude account is out of room while its own quota block lasts or while its whole lane is blocked; an instance on the
 * openrouter lane is out of room while that lane is blocked. An instance that serves no known lane has room.
 */
export function instanceHasRoom(instanceId: string, automation: readonly AutomationRecord[], now: Date, claudeInstances: readonly string[] = []): boolean {
  const lane = laneOfInstance(instanceId)
  if (lane === null) return true
  if (lane === 'claude' && blockedInstances(automation, now).has(instanceId)) return false
  return effectiveBlockedLanes(automation, now, claudeInstances)[lane] === undefined
}

/**
 * docketship#4673: the instance an attempt relaunches on, from `candidates` in order of preference (each lists the attempt's model): the first with room, else the first. Undefined when there is none.
 */
export function relaunchInstanceOf(input: { candidates: readonly string[]; automation: readonly AutomationRecord[]; now: Date; claudeInstances?: readonly string[] }): string | undefined {
  return input.candidates.find((id) => instanceHasRoom(id, input.automation, input.now, input.claudeInstances)) ?? input.candidates[0]
}

/** docketship#4212: the rows the quota rules read. A story row with an attempt group shows only its busiest attempt, so each attempt reads as a row of its own, under its attempt subject (`threadRowsOf`, as the thread rules read it). */
const quotaRowsOf = (rows: readonly Row[]): Row[] => rows.flatMap(threadRowsOf)

/** The row a quota pick names: a story, epic or PR row, or an attempt's row of its story. */
export const quotaRowOf = (rows: readonly Row[], key: SubjectKey): Row | undefined => quotaRowsOf(rows).find((row) => row.key === key)

export function quotaFailureOf(row: Row): { threadId: string; lane: Lane; resetAt: string | null } | null {
  if (row.state.kind !== 'busy' || row.state.work.kind !== 'ended') return null
  const { ending, thread } = row.state.work
  if (ending.kind !== 'errored' || ending.reason !== 'quota' || ending.lane === undefined) return null
  return { threadId: thread.threadId, lane: ending.lane, resetAt: ending.resetAt ?? null }
}

export interface QuotaRecordInput {
  rows: readonly Row[]
  automation: readonly AutomationRecord[]
  now: Date
  /** The lane a thread was launched on (from the model the bridge sent it); null when unknown. */
  laneOf: (threadId: string) => Lane | null
  /** docketship#3803: the Claude account instance a thread was launched on; null or absent when unknown (the lane alone is then blocked). */
  instanceOf?: (threadId: string) => string | null
}

/**
 * The records to write this tick. A `quota-lane` record per thread that ended on a quota error, once; a `lane-ok` record per thread that
 * is working on a lane whose newest event is a quota error, once.
 */
export function quotaLaneRecords(input: QuotaRecordInput): AutomationRecord[] {
  const out: AutomationRecord[] = []
  const at = input.now.toISOString()
  const has = (rule: AutomationRecord['rule'], threadId: string): boolean => input.automation.some((r) => r.rule === rule && r.threadId === threadId)
  const events = laneEventsOf(input.automation)
  for (const row of quotaRowsOf(input.rows)) {
    const failed = quotaFailureOf(row)
    if (failed !== null) {
      // docketship#3850: a claude lane record written before #3809 has no instance record, and blocks the whole lane. The thread's account is written now, with the lane record's reset.
      const laneRecord = input.automation.find((r) => r.rule === 'quota-lane' && r.threadId === failed.threadId)
      if (laneRecord !== undefined && failed.lane === 'claude' && !has('quota-instance', failed.threadId)) {
        const instance = input.instanceOf?.(failed.threadId) ?? null
        if (instance !== null) out.push({ threadId: failed.threadId, rule: 'quota-instance', key: instance, value: laneRecord.value, at: laneRecord.at })
      }
      if (!has('quota-lane', failed.threadId)) {
        // A generic error must not replace a longer active block with the one-hour probe. Include this tick's records and honor lane-ok.
        const until = blockedLanes([...events, ...laneEventsOf(out)], input.now)[failed.lane]?.until
        const carried = until !== undefined && Date.parse(until) > input.now.getTime() + PROBE_AFTER_MS ? until : null
        out.push({ threadId: failed.threadId, rule: 'quota-lane', key: failed.lane, value: failed.resetAt ?? carried, at })
        const instance = failed.lane === 'claude' ? (input.instanceOf?.(failed.threadId) ?? null) : null
        if (instance !== null && !has('quota-instance', failed.threadId)) out.push({ threadId: failed.threadId, rule: 'quota-instance', key: instance, value: failed.resetAt, at })
      }
      continue
    }
    if (row.state.kind !== 'busy' || row.state.work.kind !== 'working') continue
    const threadId = row.state.work.thread.threadId
    const lane = input.laneOf(threadId)
    if (lane === null || has('lane-ok', threadId)) continue
    const newest = events.filter((e) => e.lane === lane).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0]
    if (newest?.kind === 'quota') out.push({ threadId, rule: 'lane-ok', key: lane, value: null, at })
  }
  return out
}

export interface QuotaRelaunchInput {
  rows: readonly Row[]
  automation: readonly AutomationRecord[]
  now: Date
  /** #1186: `modelSelect.overflow`. Unset or false: a story waits for the claude lane to reopen instead of starting on the openrouter lane. */
  overflow?: boolean
  /** docketship#3803: the Claude account instances the hub knows. Empty or absent: a blocked account blocks the lane. */
  claudeInstances?: readonly string[]
}

/**
 * docketship#3803: the Claude account a quota relaunch starts on: an unblocked known account, the one with the most 7-day room when
 * `roomOf` reads usage, else the first. Undefined when no instance is known or every one is blocked (the launch picks as before).
 */
export function quotaRelaunchInstance(input: Pick<QuotaRelaunchInput, 'automation' | 'now' | 'claudeInstances'> & { roomOf?: (instanceId: string) => number | null }): string | undefined {
  const blocked = blockedInstances(input.automation, input.now)
  const open = (input.claudeInstances ?? []).filter((id) => !blocked.has(id))
  if (blocked.size === 0 || open.length === 0) return undefined
  const room = (id: string): number => input.roomOf?.(id) ?? -1
  return open.reduce((a, b) => (room(b) > room(a) ? b : a))
}

/**
 * The story, epic and PR rows to press Start new on this tick: the newest thread ended on a quota error, no relaunch is on record for that thread,
 * the row is under its relaunch cap, and at least one lane is open (the other lane has room, or the failed lane's block has passed).
 * With both lanes blocked the row waits, and the first tick after the earlier reset picks it.
 */
export function pickQuotaRelaunches(input: QuotaRelaunchInput): SubjectKey[] {
  const blocked = effectiveBlockedLanes(input.automation, input.now, input.claudeInstances)
  if (blocked.claude !== undefined && (input.overflow !== true || blocked.openrouter !== undefined)) return []
  const picks: SubjectKey[] = []
  // docketship#4724: a group the owner kept or a budget stop abandoned has decided its attempts; none of them runs again.
  const decided = new Set(input.rows.flatMap((row) => (row.attempts !== undefined && storedDecisionOf(row.attempts) !== null ? row.attempts.map((a) => a.subject) : [])))
  for (const row of quotaRowsOf(input.rows)) {
    if (decided.has(row.key)) continue
    if (row.kind !== 'story' && row.kind !== 'epic' && row.kind !== 'pr') continue
    const failed = quotaFailureOf(row)
    if (failed === null) continue
    const relaunches = input.automation.filter((r) => r.rule === 'quota-relaunch' && r.key === row.key && r.value !== QUOTA_RELAUNCH_REFUSED)
    if (relaunches.some((r) => r.threadId === failed.threadId) || relaunches.length >= MAX_QUOTA_RELAUNCHES) continue
    picks.push(row.key)
  }
  return picks
}
