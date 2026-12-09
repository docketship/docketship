// docketship#4083: the merge batch lifecycle (reqts/merge-batch.md § State machine). Pure: no I/O, `now` is an argument.
//
// A batch is a sequence of automation records, one per transition. Subject `batch:<repo>:<base>:<id>`, rule `batch`, `key` is the batch id,
// `value` is the JSON of the new state. `step` computes the next state from a state and an event; `foldBatch` reads the current state
// back from the records, so a restart resumes from the ledger.

import { z } from 'zod'
import type { AutomationRecord } from './model.js'

/** A PR in a batch: its number and the head sha the batch tested. */
export interface PrRef {
  number: number
  headSha: string
}

/** The first `prefix` PRs of the batch, merged onto `baseSha`. docketship#5244: prefix 0 is the base alone, tested before a bisect blames PR 1. */
interface Probe {
  prefix: number
}

const ABANDON_REASONS = ['single', 'queue-appeared', 'base-moved', 'ci-timeout', 'conflict', 'paused-too-long', 'owner', 'base-red'] as const
type AbandonReason = (typeof ABANDON_REASONS)[number]

export type BatchState =
  | { kind: 'forming'; prs: PrRef[]; /** ISO deadline */ formedBy: string }
  | { kind: 'testing'; prs: PrRef[]; baseSha: string; branch: string; candidateSha: string; probe: Probe; testBy: string }
  | { kind: 'green'; prs: PrRef[]; baseSha: string; candidateSha: string }
  /** `prs` are the PRs to merge, in order; `landed` holds the numbers merged so far; `guilty` is the PR a bisect blamed, or null. `candidateSha` is the tested sha of a green batch (a bisect has none): the hub compares its tree with the base after the last merge. */
  | { kind: 'landing'; prs: PrRef[]; baseSha: string; landed: number[]; guilty: PrRef | null; candidateSha?: string }
  | { kind: 'bisecting'; prs: PrRef[]; baseSha: string; greenPrefix: number; redPrefix: number; probe: Probe; testBy: string }
  /** `prs` are the PRs this batch merged (empty when nothing landed); `guilty` is the PR the batch run blamed, or null. */
  | { kind: 'landed'; prs: PrRef[]; guilty: PrRef | null }
  /** `culprit` is the PR whose merge into the candidate conflicted. `red` is true when the batch failed its checks and ended before a bisect named a PR, so the lane may not merge its PRs at these heads without a passing batch.
   * docketship#5244: reason `base-red` means the base alone failed the batch checks, so no PR is blamed and the PRs take the direct path at these heads. */
  | { kind: 'abandoned'; prs: PrRef[]; reason: AbandonReason; culprit?: PrRef; red?: true }

type BatchKind = BatchState['kind']

/** The candidate branch the hub built for a batch: the base head, the ref created for it, and the sha after merging each PR head into it. */
interface Candidate {
  baseSha: string
  branch: string
  candidateSha: string
}

/** Policy values the transitions read (`merge_batch` in `.github/docketship.yml`, plus `pause_abandon`). */
export interface BatchConfig {
  /** PRs per batch. */
  max: number
  /** How long the first due PR waits for company. */
  formWindowMs: number
  /** How long a testing or bisecting batch may wait for its checks. */
  testTimeoutMs: number
  /** How long the pause switch may stay on before a forming or green batch is abandoned. */
  pauseAbandonMs: number
}

export type BatchEvent =
  /** A PR row reads `auto` and its `mergesAt` passed. The four booleans are the table's guards, read by the hub. */
  | { type: 'pr-due'; pr: PrRef; optedIn: boolean; baseHasQueue: boolean; paused: boolean; openBatch: boolean }
  /** The forming deadline fired, or `max` PRs are in. `candidate` is set when the hub built the candidate branch (2 or more PRs). */
  | { type: 'form-closed'; trigger: 'deadline' | 'max'; candidate?: Candidate }
  /** The batch-tier checks on `candidateSha` finished. */
  | { type: 'batch-checks'; candidateSha: string; result: 'pass' | 'fail' }
  /** The probe of `prefix` PRs finished its batch-tier checks. */
  | { type: 'probe-result'; prefix: number; result: 'pass' | 'fail' }
  /** The testing or bisecting deadline (`testBy`) fired. */
  | { type: 'timeout' }
  /** Merging a PR head into the candidate returned a conflict; `pr` is the PR whose merge conflicted. */
  | { type: 'conflict'; pr?: PrRef }
  /** The hub may land a green batch: `paused` is the lane switch, `baseHeadSha` is the base head just read. */
  | { type: 'land'; paused: boolean; baseHeadSha: string }
  /** The base head was read and may differ from the batch's `baseSha`. */
  | { type: 'base-head'; baseHeadSha: string }
  /** `mergeThenRecord` merged PR `number` at its head. */
  | { type: 'pr-merged'; number: number }
  /** PR `number` pushed a new head or closed; while forming, also a PR that stopped being due. */
  | { type: 'pr-changed'; number: number }
  /** The repo file no longer turns batching on. */
  | { type: 'opted-out' }
  /** The base gained a `merge_queue` rule. */
  | { type: 'queue-appeared' }
  /** The pause switch has been on since `pausedSince`. */
  | { type: 'paused-too-long'; pausedSince: string }

type StepResult = { ok: true; state: BatchState } | { ok: false; error: 'invalid-transition' }

const invalid: StepResult = { ok: false, error: 'invalid-transition' }
const next = (state: BatchState): StepResult => ({ ok: true, state })
const abandon = (prs: PrRef[], reason: AbandonReason, over: { culprit?: PrRef; red?: true } = {}): StepResult => next({ kind: 'abandoned', prs, reason, ...over })
const inBatch = (prs: readonly PrRef[], number: number): boolean => prs.some((p) => p.number === number)
const iso = (now: Date, plusMs: number): string => new Date(now.getTime() + plusMs).toISOString()
const reached = (deadline: string, now: Date): boolean => now.getTime() >= Date.parse(deadline)

/** The next probe between a green prefix and a red prefix more than 1 apart: the midpoint, rounded down. */
function midpointPrefix(greenPrefix: number, redPrefix: number): number {
  return Math.floor((greenPrefix + redPrefix) / 2)
}

/**
 * The bisect range after a probe result: another probe, or the first red PR found. docketship#5244: a range of PR 1 alone has no probe that showed the base green, so the base alone
 * (prefix 0) is probed first; a base that fails alone would read every prefix red and blame PR 1 for it.
 */
function narrowed(state: Extract<BatchState, { kind: 'bisecting' }>, greenPrefix: number, redPrefix: number, now: Date, config: BatchConfig): StepResult {
  if (redPrefix - greenPrefix > 1) {
    return next({ ...state, greenPrefix, redPrefix, probe: { prefix: midpointPrefix(greenPrefix, redPrefix) }, testBy: iso(now, config.testTimeoutMs) })
  }
  if (greenPrefix === 0) return next({ ...state, greenPrefix, redPrefix, probe: { prefix: 0 }, testBy: iso(now, config.testTimeoutMs) })
  return blame(state, greenPrefix, redPrefix)
}

/** The first red PR is PR `redPrefix`: the PRs before it land; with none before it, nothing lands and the batch ends. */
function blame(state: Extract<BatchState, { kind: 'bisecting' }>, greenPrefix: number, redPrefix: number): StepResult {
  const guilty = state.prs[redPrefix - 1]
  if (guilty === undefined) return invalid
  if (greenPrefix === 0) return next({ kind: 'landed', prs: [], guilty })
  return next({ kind: 'landing', prs: state.prs.slice(0, greenPrefix), baseSha: state.baseSha, landed: [], guilty })
}

/**
 * One transition. `state` is null before the batch exists. A pair (state, event, guard) that the table in reqts/merge-batch.md does not list
 * returns `invalid-transition`, and so does a listed pair whose guard fails.
 */
export function step(state: BatchState | null, event: BatchEvent, now: Date, config: BatchConfig): StepResult {
  if (state === null) {
    if (event.type !== 'pr-due') return invalid
    if (!event.optedIn || event.baseHasQueue || event.paused || event.openBatch) return invalid
    return next({ kind: 'forming', prs: [event.pr], formedBy: iso(now, config.formWindowMs) })
  }
  // Any open state: the base gained a queue, or the repo turned batching off.
  if (event.type === 'queue-appeared' || event.type === 'opted-out') {
    return isOpenBatch(state) ? abandon(state.prs, event.type === 'queue-appeared' ? 'queue-appeared' : 'owner') : invalid
  }
  switch (state.kind) {
    case 'forming':
      switch (event.type) {
        case 'pr-due':
          if (state.prs.length >= config.max || state.prs.some((p) => p.number === event.pr.number)) return invalid
          return next({ ...state, prs: [...state.prs, event.pr] })
        case 'form-closed': {
          if (event.trigger === 'deadline' && !reached(state.formedBy, now)) return invalid
          if (event.trigger === 'max' && state.prs.length < config.max) return invalid
          if (state.prs.length < 2) return event.trigger === 'deadline' ? abandon(state.prs, 'single') : invalid
          const c = event.candidate
          if (c === undefined) return invalid
          return next({ kind: 'testing', prs: state.prs, ...c, probe: { prefix: state.prs.length }, testBy: iso(now, config.testTimeoutMs) })
        }
        case 'paused-too-long':
          return now.getTime() - Date.parse(event.pausedSince) > config.pauseAbandonMs ? abandon(state.prs, 'paused-too-long') : invalid
        case 'pr-changed': {
          if (!inBatch(state.prs, event.number)) return invalid
          const rest = state.prs.filter((p) => p.number !== event.number)
          return rest.length === 0 ? abandon(state.prs, 'base-moved') : next({ ...state, prs: rest })
        }
        case 'conflict':
          return abandon(state.prs, 'conflict', event.pr === undefined ? {} : { culprit: event.pr })
        case 'timeout':
          // A candidate that still could not be built `test_timeout` after the form deadline would hold the lane for good.
          return now.getTime() >= Date.parse(state.formedBy) + config.testTimeoutMs ? abandon(state.prs, 'ci-timeout') : invalid
        default:
          return invalid
      }
    case 'testing':
      switch (event.type) {
        case 'batch-checks': {
          if (event.candidateSha !== state.candidateSha) return invalid
          if (event.result === 'pass') return next({ kind: 'green', prs: state.prs, baseSha: state.baseSha, candidateSha: state.candidateSha })
          // docketship#5244: a red batch of one PR probes the base alone before it blames that PR.
          return next({
            kind: 'bisecting', prs: state.prs, baseSha: state.baseSha, greenPrefix: 0, redPrefix: state.probe.prefix,
            probe: { prefix: state.probe.prefix === 1 ? 0 : midpointPrefix(0, state.probe.prefix) }, testBy: iso(now, config.testTimeoutMs),
          })
        }
        case 'timeout':
          return reached(state.testBy, now) ? abandon(state.prs, 'ci-timeout') : invalid
        case 'conflict':
          return abandon(state.prs, 'conflict', event.pr === undefined ? {} : { culprit: event.pr })
        case 'pr-changed':
          return inBatch(state.prs, event.number) ? abandon(state.prs, 'base-moved') : invalid
        default:
          return invalid
      }
    case 'green':
      switch (event.type) {
        case 'land':
          if (event.paused || event.baseHeadSha !== state.baseSha) return invalid
          return next({ kind: 'landing', prs: state.prs, baseSha: state.baseSha, landed: [], guilty: null, candidateSha: state.candidateSha })
        case 'pr-changed':
          return inBatch(state.prs, event.number) ? abandon(state.prs, 'base-moved') : invalid
        case 'base-head':
          return event.baseHeadSha !== state.baseSha ? abandon(state.prs, 'base-moved') : invalid
        case 'paused-too-long':
          return now.getTime() - Date.parse(event.pausedSince) > config.pauseAbandonMs ? abandon(state.prs, 'paused-too-long') : invalid
        default:
          return invalid
      }
    case 'landing':
      switch (event.type) {
        case 'pr-merged': {
          if (state.prs[state.landed.length]?.number !== event.number) return invalid
          const landedNow = [...state.landed, event.number]
          if (landedNow.length === state.prs.length) return next({ kind: 'landed', prs: state.prs, guilty: state.guilty })
          return next({ ...state, landed: landedNow })
        }
        case 'pr-changed':
          // A merged PR that closes is the merge itself. Only a PR still to land, or one outside the batch, is a change the batch cannot ignore.
          return state.prs.some((p) => p.number === event.number) && !state.landed.includes(event.number) ? abandon(state.prs, 'base-moved') : invalid
        default:
          return invalid
      }
    case 'bisecting':
      switch (event.type) {
        case 'probe-result':
          if (event.prefix !== state.probe.prefix) return invalid
          // docketship#5244: the base alone. Green: PR 1 broke the batch. Red: the base fails the batch checks without any PR, so no PR is blamed.
          if (event.prefix === 0) return event.result === 'pass' ? blame(state, 0, state.redPrefix) : abandon(state.prs, 'base-red')
          return event.result === 'pass'
            ? narrowed(state, event.prefix, state.redPrefix, now, config)
            : narrowed(state, state.greenPrefix, event.prefix, now, config)
        case 'timeout':
          return reached(state.testBy, now) ? abandon(state.prs, 'ci-timeout', { red: true }) : invalid
        default:
          return invalid
      }
    case 'landed':
    case 'abandoned':
      return invalid
  }
}

const OPEN_KINDS: ReadonlySet<BatchKind> = new Set<BatchKind>(['forming', 'testing', 'green', 'landing', 'bisecting'])

export type OpenBatchState = Exclude<BatchState, { kind: 'landed' } | { kind: 'abandoned' }>

/** True while the batch has not ended. */
export function isOpenBatch(state: BatchState): state is OpenBatchState {
  return OPEN_KINDS.has(state.kind)
}

// ---- records: the ledger side of the state machine ----

const PrRefSchema = z.object({ number: z.number().int(), headSha: z.string() })
const ProbeSchema = z.object({ prefix: z.number().int().min(0) })
const Prs = z.array(PrRefSchema)

/** The JSON a `batch` record carries in `value`. Keys outside the state type are dropped on read. */
const BatchStateSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('forming'), prs: Prs, formedBy: z.string() }),
  z.object({ kind: z.literal('testing'), prs: Prs, baseSha: z.string(), branch: z.string(), candidateSha: z.string(), probe: ProbeSchema, testBy: z.string() }),
  z.object({ kind: z.literal('green'), prs: Prs, baseSha: z.string(), candidateSha: z.string() }),
  z.object({ kind: z.literal('landing'), prs: Prs, baseSha: z.string(), landed: z.array(z.number().int()), guilty: PrRefSchema.nullable(), candidateSha: z.string().optional() }),
  z.object({ kind: z.literal('bisecting'), prs: Prs, baseSha: z.string(), greenPrefix: z.number().int().min(0), redPrefix: z.number().int().min(1), probe: ProbeSchema, testBy: z.string() }),
  z.object({ kind: z.literal('landed'), prs: Prs, guilty: PrRefSchema.nullable() }),
  z.object({ kind: z.literal('abandoned'), prs: Prs, reason: z.enum(ABANDON_REASONS), culprit: PrRefSchema.optional(), red: z.literal(true).optional() }),
])

/** The state a record's `value` holds, or null for a missing value, bad JSON, or a shape the state type does not allow. */
export function parseBatchState(value: string | null): BatchState | null {
  if (value === null) return null
  let json: unknown
  try {
    json = JSON.parse(value)
  } catch {
    return null
  }
  const parsed = BatchStateSchema.safeParse(json)
  return parsed.success ? parsed.data : null
}

/** `batch:<repo>:<base>:<id>`: the subject the batch's records are written under. */
export function batchSubject(repo: string, base: string, id: string): string {
  return `batch:${repo}:${base}:${id}`
}

/** The record for one transition: the new state, keyed by the batch id. `over` adds the ledger's optional fields (status, messageId). */
export function batchRecord(repo: string, base: string, id: string, state: BatchState, at: string, over: Partial<AutomationRecord> = {}): AutomationRecord {
  return { threadId: batchSubject(repo, base, id), rule: 'batch', key: id, value: JSON.stringify(state), at, ...over }
}

export interface BatchFold {
  id: string
  /** The record subject, `batch:<repo>:<base>:<id>`. */
  subject: string
  state: BatchState
  /** `at` of the record the state came from. */
  at: string
}

/** Newest first by `at`; a tie goes to the larger `value`, so the result does not depend on the order of the input. */
function newer(a: AutomationRecord, b: AutomationRecord): boolean {
  if (a.at !== b.at) return a.at > b.at
  return (a.value ?? '') > (b.value ?? '')
}

/** Each record's parsed state. A record never changes, and the hub folds the whole ledger several times a pass, so each is parsed once. */
const parsedStates = new WeakMap<AutomationRecord, BatchState | null>()
function stateOfRecord(record: AutomationRecord): BatchState | null {
  let state = parsedStates.get(record)
  if (state === undefined) {
    state = parseBatchState(record.value)
    parsedStates.set(record, state)
  }
  return state
}

/**
 * The current state of every batch in `records`: the newest readable `batch` record per batch id. A duplicate or an out-of-order record
 * gives the same answer as the ordered list. Records of other rules, with no key, or with an unreadable value are skipped.
 */
export function foldBatches(records: readonly AutomationRecord[]): BatchFold[] {
  const latest = new Map<string, { record: AutomationRecord; state: BatchState }>()
  for (const record of records) {
    if (record.rule !== 'batch' || record.key === null) continue
    const state = stateOfRecord(record)
    if (state === null) continue
    const held = latest.get(record.key)
    if (held === undefined || newer(record, held.record)) latest.set(record.key, { record, state })
  }
  return [...latest.entries()]
    .map(([id, { record, state }]) => ({ id, subject: record.threadId, state, at: record.at }))
    .sort((a, b) => (a.at !== b.at ? (a.at < b.at ? -1 : 1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}
