// docketship#2610 (reqts/self-healing.md): invariant `merge-stalled`. Rows sat past "Auto-merges at" for four hours while a stuck claim held the merge lane. Each `auto` PR row gets one deadline at
// `mergesAt` plus 15 minutes (`RowDeadlines`: one timer per row, cancelled when the row stops being auto or merges). When it fires and the PR is still open and still `auto`, this module names the
// blocker in a fixed order: a held merge claim, the github lease not held, checks not green on the recorded head, a conflict. A stale claim is released (through the `claim-stuck` repair); any
// other blocker escalates the row: the `heal:merge-stalled` record's key is the reason, and the row's note reads it (`staleNoteOf`). It merges nothing and writes nothing to GitHub.
// docketship#2656: a PR the lane is still working on is not stalled. A merge claim younger than the in-flight window, or a PR queued behind another PR of the repo (`mergeLane`: one merge per repo per tick), writes no record;
// the deadline is armed again 5 minutes on, so a claim that goes stuck, or a PR that reaches the head of the queue and still does not merge, is named then.
// docketship#3043: a PR that reaches the head of the queue is merged on the lane's next tick. The four `no blocker found` records written after #2656 each preceded the PR's merge by 4 s to 3 min, so the first look that finds no blocker
// writes no record; the record is written only when a second look, at least 5 minutes on, finds the same PR still unblocked and still unmerged. A look that finds a blocker or a queue ahead of the PR starts the count over.
// docketship#4545: two more lane states read as waiting. A merge GitHub refused as retryable (`checks still running`) frees its claim and writes no record, so the github runner reports each refusal here
// (`noteRefused`); one at the PR head under 5 minutes old is the lane retrying. A confirmed merge claim with a `merge-queued` record at the head and no `merge-landed` is a PR in GitHub's merge queue; `queue-ejected` names a drop.
// docketship#4702: the lane waits for a head's done-check. A PR whose run can still report back is waiting; one with no such run is named. A PR that waits is not ahead of another in the queue.
// docketship#5098: the deadline reads the PRs fresh beside the rows of the last pass. The derive reads no PR `auto` with red, pending or missing checks (unless `afterPr: none`) or with a conflict, so such a
// blocker means the row is behind the snapshot, and the next derive moves it off `auto`. The first look writes no record; a second look at least 5 minutes on that still finds the row `auto` names it.
// docketship#5409: a missing github lease gets the same second look. One look on 2026-12-03T20:01:58Z found no lease for #5270 and #5272 within 1.4 s, and the 24 h repair cap kept that note on both rows
// for a day while a failed merge batch was what held them.
// docketship#138: seven green PRs sat at "Auto-merges at" for 18 hours behind a stack hold and no note named it. A hold `dueCandidates` names (a stack, an update hold, a verify gate) reads as waiting until the PR is 30 minutes
// past "Auto-merges at"; after that the record's key is the hold's reason. A PR that only waits its turn (one merge per repo per tick), a pause, a freeze and a done-check run still in flight stay waiting.
// docketship#299: a hub restart re-arms every passed deadline, so the check ran again on an unchanged hold once the 24 h cap lapsed, and two records of prediction#3868 filed a self-heal story. A check
// whose cause equals the subject's newest record at or after the row's "Auto-merges at" writes nothing; a stale-claim release still runs.
import { mergeLane } from '../../../src/core/automation.ts'
import { batchWaitOf } from '../../../src/core/batch-lane.ts'
import { doneCheckWaitOf, isDoneCheckRecord } from '../../../src/core/done-check-gate.ts'
import { readyChecks } from '../../../src/core/checks.ts'
import { HEAL_INVARIANTS, healRule } from '../../../src/core/heal.ts'
import { laneHoldOf } from '../../../src/core/merge-pause.ts'
import { MERGE_UPDATED_RULE } from '../../../src/core/merge-update-hold.ts'
import type { AutomationRecord, PolicySnapshot, PrSnapshot, Row, SubjectKey } from '../../../src/core/model.ts'
import type { StalledMerge } from '../../../src/readiness/probes.ts'
import { IN_FLIGHT_MS, type ClaimInspection, type EffectClaims } from '../../../src/state/effect-claims.ts'
import type { HubHeal } from './heal.ts'
import { queuedOf } from './queue-ejected.ts'
import type { RowDeadlines } from './row-deadlines.ts'

/** How long after "Auto-merges at" the lane may take before the row counts as stalled. */
const STALL_MS = 15 * 60_000
const MIN_MS = 60_000
/** docketship#2656: how long after a deadline that found the lane working on the PR (a claim in flight, or the PR queued behind another) the check looks again. */
const RECHECK_MS = 5 * MIN_MS
/** docketship#138: how long after "Auto-merges at" a hold the lane names (a stack, an update hold, a verify gate) counts as waiting; past it the row's note carries the hold's reason. */
const HOLD_STALL_MS = 30 * MIN_MS

export interface MergeStalledOptions {
  /** `all` gives the heal records the hub sees, so a check that finds the cause the row's note already names writes nothing (docketship#299). */
  heal: Pick<HubHeal, 'run' | 'all'>
  deadlines: RowDeadlines
  /** The rows and PRs as they are when a deadline fires. */
  read(): Promise<{ rows: readonly Row[]; prs: readonly PrSnapshot[] }>
  /** The claim reader of the effect claims the merge lane uses; null: no claims are taken, so none blocks. */
  claims: Pick<EffectClaims, 'inspect'> | null
  /** Frees a stuck claim through the heal runner (`claimStuckHook`). */
  releaseClaim(claim: ClaimInspection): Promise<boolean>
  /** docketship#4082, #4084: the automation records (`merge-pause`, `merge-resume`, `batch`) and the policy (`merge_freeze`, `merge_batch`) the lane reads. A PR held by a pause or a freeze is waiting, not stalled. Absent: no hold. docketship#4702: the two done-check rules' records, the policy and `autostartRepos` say which PRs wait for a done-check. */
  lane?: { records: () => readonly AutomationRecord[]; policy: () => PolicySnapshot; autostartRepos?: () => readonly string[] | null }
  /** True while the store names this hub the github class's owner. */
  holds(): Promise<boolean>
  /** docketship#4545: one PR subject's automation records; a `merge-queued` record at the head with no `merge-landed` after it is a PR in GitHub's merge queue. Absent: none. */
  recordsOf?: (subject: SubjectKey) => readonly AutomationRecord[]
  /** The clock in epoch ms; a check that finds the lane still working arms its next look from it. */
  now(): number
  warn?: (message: string) => void
}

/** Why one PR did not merge, and the repair when the blocker is a stale claim. */
interface Blocker {
  reason: string
  repair?: () => Promise<void>
  /** True when the lane is working on the PR (a claim in flight, or a PR ahead of it in the queue): nothing is stalled yet, so no record is written and the check runs again. */
  waiting?: true
  /** docketship#5098: `row-behind` when the derive would not read this snapshot `auto`, so the row predates it. docketship#5409: `no-lease` when the hub did not hold the github lease. Only a second look 5 minutes on that finds the same writes the record. */
  secondLook?: 'row-behind' | 'no-lease'
}

export interface MergeStalled {
  /** Registers a deadline for each `auto` PR row not yet registered at its `mergesAt`, and cancels the deadline of a row that stopped being `auto`. Call it with the rows a derive just produced. */
  sync(rows: readonly Row[]): void
  /** Runs the check for one PR now (the deadline calls it). */
  check(key: SubjectKey): Promise<void>
  /** The first blocker of `snap` in the fixed order, or null when none holds. `state` is the rows and PRs the caller already read. */
  blockerOf(snap: PrSnapshot, state?: { rows: readonly Row[]; prs: readonly PrSnapshot[] }): Promise<Blocker | null>
  /** docketship#4545: the github runner reports a merge GitHub refused as retryable; for 5 minutes the check reads the PR at that head as the lane retrying. */
  noteRefused(key: SubjectKey, headSha: string, reason: string): void
  /** Resolves when every check a deadline started has finished. */
  settled(): Promise<void>
}

/**
 * docketship#138: the `auto` PR rows the readiness run lists as stalled. A row is stalled when its newest `heal:merge-stalled` record is no older than the row's current "Auto-merges at"; a record from before
 * it belongs to an earlier episode, and a row that merged or left `auto` is not in `rows` as an auto row. The record's key is the reason.
 */
export function stalledMergesOf(rows: readonly Row[], automation: readonly AutomationRecord[]): StalledMerge[] {
  const rule = healRule('merge-stalled')
  const newest = new Map<string, AutomationRecord>()
  for (const r of automation) {
    if (r.rule !== rule || r.key === null) continue
    const held = newest.get(r.threadId)
    if (held === undefined || Date.parse(r.at) > Date.parse(held.at)) newest.set(r.threadId, r)
  }
  const stalled: StalledMerge[] = []
  for (const row of rows) {
    if (row.kind !== 'pr' || row.state.facts.kind !== 'auto') continue
    const record = newest.get(row.key)
    if (record?.key == null || Date.parse(record.at) < Date.parse(row.state.facts.mergesAt)) continue
    stalled.push({ subject: row.key, reason: record.key, at: record.at })
  }
  return stalled
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function createMergeStalled(options: MergeStalledOptions): MergeStalled {
  const warn = options.warn ?? (() => undefined)
  /** The `mergesAt` each registered row was registered with. */
  const registered = new Map<SubjectKey, string>()
  const running = new Set<Promise<void>>()
  /** docketship#3043, #5098: when the first look found no blocker for a row (it heads the queue), or a blocker the row has not caught up with, or no github lease (docketship#5409); cleared by any look that finds something else, and when the row stops being `auto`. */
  const firstLook = new Map<SubjectKey, { what: 'unblocked' | NonNullable<Blocker['secondLook']>; at: number }>()
  /** docketship#4545: the newest retryable merge refusal of each row; cleared when the row stops being `auto`. */
  const refused = new Map<SubjectKey, { headSha: string; reason: string; atMs: number }>()

  async function blockerOf(snap: PrSnapshot, given?: { rows: readonly Row[]; prs: readonly PrSnapshot[] }): Promise<Blocker | null> {
    if (options.claims !== null && snap.headSha !== null) {
      const claim = await options.claims.inspect({ subject: snap.key, kind: 'merge', instance: `${snap.repo.toLowerCase()}#${snap.number}:${snap.headSha}` })
      if (claim !== null) {
        // A claim younger than the in-flight window is the lane merging this PR now, whether or not it confirmed yet.
        if (!claim.stuck && claim.ageMs !== null && claim.ageMs <= IN_FLIGHT_MS) return { reason: `the merge lane is merging it (claim held by ${claim.holder} for ${Math.round(claim.ageMs / MIN_MS)} min)`, waiting: true }
        const age = claim.ageMs === null ? 'with no grant time' : `for ${Math.round(claim.ageMs / MIN_MS)} min`
        if (claim.stuck) return { reason: `merge claim held by ${claim.holder} ${age} with no confirm`, repair: async () => void (await options.releaseClaim(claim)) }
        const queued = claim.confirmed ? queuedOf(options.recordsOf?.(snap.key) ?? []) : null
        if (queued !== null && queued.sha === snap.headSha) return { reason: `GitHub's merge queue holds it (queued at ${queued.record.at})`, waiting: true }
        return { reason: `merge claim held by ${claim.holder} ${age}${claim.confirmed ? ', confirmed done' : ''}` }
      }
    }
    const refusal = refused.get(snap.key)
    if (refusal !== undefined && refusal.headSha === snap.headSha && options.now() - refusal.atMs < RECHECK_MS) return { reason: `GitHub refused the merge and the lane tries again: ${refusal.reason}`, waiting: true }
    // docketship#5409: a lease read can miss for a moment (a restart before the ledger loads, a renewal); the first look writes nothing, and only a second look 5 minutes on that still finds no lease names it.
    if (!(await options.holds())) return { reason: 'the hub does not hold the github lease', secondLook: 'no-lease' }
    const repoPolicy = options.lane?.policy().repos[snap.repo.toLowerCase()]
    // docketship#5098: prFacts reads a non-green head `auto` only under `afterPr: none`; under any other value the row that is `auto` predates these checks.
    if (snap.headSha === null || readyChecks(snap, repoPolicy?.checks) !== 'success') return { reason: `checks not green on ${snap.headSha ?? 'an unread head'}`, ...(repoPolicy?.afterPr === 'none' ? {} : { secondLook: 'row-behind' as const }) }
    if (snap.mergeable === 'CONFLICTING') return { reason: `the PR conflicts with ${snap.baseRef}`, secondLook: 'row-behind' }
    // docketship#4082: the owner's pause or a freeze window holds the lane on purpose; the check looks again in 5 minutes and writes no record.
    const hold = options.lane === undefined ? null : laneHoldOf(snap.repo, options.lane.records(), options.lane.policy().repos[snap.repo.toLowerCase()]?.mergeFreeze ?? [], new Date(options.now()))
    if (hold !== null) return { reason: hold, waiting: true }
    // docketship#4084: a merge batch holds the PR on purpose. An open batch is waiting while it is inside its time; a failed batch's PR has nothing that will merge it, so the row says why.
    const batched = options.lane === undefined ? null : batchWaitOf(options.lane.records(), options.lane.policy().repos[snap.repo.toLowerCase()], snap, new Date(options.now()))
    if (batched !== null) return batched
    const doneChecks = options.lane === undefined ? undefined : { automation: options.lane.records().filter(isDoneCheckRecord), policy: options.lane.policy(), autostartRepos: options.lane.autostartRepos?.() ?? null }
    const unproven = doneChecks === undefined ? null : doneCheckWaitOf(snap, { ...doneChecks, now: new Date(options.now()) })
    if (unproven !== null) return unproven.running ? { reason: unproven.reason, waiting: true } : { reason: unproven.reason }
    // The lane merges one PR per repo per tick, so a PR can wait behind others past its deadline. It is stalled only when it heads the queue and still does not merge.
    const state = given ?? (await options.read())
    // docketship#5280: the lane's `merge-updated` records say which PR holds the base while its updated head runs checks; no other record enters this read (an `auto-merge` record would spend a head here).
    const updates = options.lane?.records().filter((r) => r.rule === MERGE_UPDATED_RULE) ?? []
    const lane = mergeLane({ rows: state.rows, prs: state.prs, ...doneChecks, automation: [...(doneChecks?.automation ?? []), ...updates], now: new Date(options.now()) })
    const queued = lane.queued.get(snap.key)
    if (queued === undefined) return null
    // docketship#138: a PR that waits its turn is waiting however long; a PR a named hold keeps out of the lane for 30 minutes past "Auto-merges at" is stalled, and the record names the hold.
    const facts = state.rows.find((r) => r.key === snap.key)?.state.facts
    const heldTooLong = lane.held.has(snap.key) && facts?.kind === 'auto' && options.now() - Date.parse(facts.mergesAt) >= HOLD_STALL_MS
    return heldTooLong ? { reason: queued } : { reason: queued, waiting: true }
  }

  /**
   * docketship#299: the cause of the subject's newest `heal:merge-stalled` record when it is no older than `mergesAt` (this episode of the row), else null. A hub restart re-arms every passed deadline,
   * so the check runs again on an unchanged blocker once the 24 h cap has lapsed.
   */
  const noted = (key: SubjectKey, mergesAt: string): string | null => {
    const rule = healRule('merge-stalled')
    let newest: AutomationRecord | undefined
    for (const r of options.heal.all()) if (r.rule === rule && r.threadId === key && (newest === undefined || Date.parse(r.at) > Date.parse(newest.at))) newest = r
    return newest !== undefined && Date.parse(newest.at) >= Date.parse(mergesAt) ? newest.key : null
  }

  async function check(key: SubjectKey): Promise<void> {

    const { rows, prs } = await options.read()
    const row = rows.find((r) => r.key === key)
    const snap = prs.find((p) => p.key === key)
    if (row === undefined || snap === undefined || row.kind !== 'pr' || row.state.facts.kind !== 'auto') {
      firstLook.delete(key)
      return
    }
    const found = await blockerOf(snap, { rows, prs })
    if (found?.waiting === true) {
      firstLook.delete(key)
      options.deadlines.set(key, options.now() + RECHECK_MS, () => start(key))
      return
    }
    const what = found === null ? 'unblocked' : (found.secondLook ?? null)
    if (what !== null) {
      const seen = firstLook.get(key)
      const first = seen?.what === what ? seen.at : undefined
      if (first === undefined || options.now() - first < RECHECK_MS) {
        if (first === undefined) firstLook.set(key, { what, at: options.now() })
        options.deadlines.set(key, (first ?? options.now()) + RECHECK_MS, () => start(key))
        return
      }
    }
    firstLook.delete(key)
    const blocker = found ?? { reason: `no blocker found: the merge lane has not merged it since ${row.state.facts.mergesAt}` }
    // docketship#299: the row's note already reads this cause for this "Auto-merges at"; a second record names nothing new, and two records of one subject in 7 days file a self-heal story.
    if (blocker.repair === undefined && noted(key, row.state.facts.mergesAt) === blocker.reason) return
    await options.heal.run({ subject: key, invariant: 'merge-stalled', cause: blocker.reason, reversal: HEAL_INVARIANTS['merge-stalled']?.reversal ?? '' }, blocker.repair ?? (async () => undefined))
  }

  const start = (key: SubjectKey): void => {
    const run = check(key).catch((error: unknown) => warn(`hub heal: merge-stalled for ${key} failed: ${errorText(error)}`))
    running.add(run)
    const release = (): void => void running.delete(run)
    void run.then(release, release)
  }

  return {
    sync(rows) {
      const live = new Map<SubjectKey, string>()
      for (const row of rows) if (row.kind === 'pr' && row.state.facts.kind === 'auto') live.set(row.key, row.state.facts.mergesAt)
      for (const [key, mergesAt] of live) {
        if (registered.get(key) === mergesAt) continue
        registered.set(key, mergesAt)
        options.deadlines.set(key, Date.parse(mergesAt) + STALL_MS, () => start(key))
      }
      for (const key of [...registered.keys()]) {
        if (live.has(key)) continue
        registered.delete(key)
        firstLook.delete(key)
        refused.delete(key)
        options.deadlines.cancel(key)
      }
    },
    check,
    blockerOf,
    noteRefused(key, headSha, reason) {
      refused.set(key, { headSha, reason, atMs: options.now() })
    },
    async settled() {
      while (running.size > 0) await Promise.all([...running])
    },
  }
}
