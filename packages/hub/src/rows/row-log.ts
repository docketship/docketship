// #413 (reqts/row-status-log.md "Contract"): one log per row in the shared state store (#2132; the bridge's own `state.db` when there is none). A
// transition entry records a derived row changing (layer `core`; the hub's rows service calls `observeCore` once per derive); an attempt entry records a button (`action`) or an
// automation step (`automation`) that tried to change it. A log write never fails the caller.
import { z } from 'zod'
import { ports } from '../../../../src/ports/index.js'
import type { PrRef, Row, SubjectKey } from '../../../../src/core/model.js'
import type { PrStateName } from '../../../core/src/pr-rows.ts'
import type { StateStore } from '../../../../src/state/state-store.js'
import { errorMessage } from '../../../../src/util/errors.js'
import type { ArchivedEntry, RowLogArchive } from './row-log-archive.js'
import {
  createSharedRowLog,
  readSharedRowLog,
  ROW_LOG_AUTOMATION_SET,
  ROW_LOG_SNAPSHOT_SET,
  ROW_LOG_SUBJECT_SET,
  ROW_LOG_TRANSITION_SET,
  appendRowLogAutostart,
  readRowLogAutostarts,
  type RowLogEntry,
} from './shared-row-log.js'

export type { RowLogEntry }

/**
 * One `observeCore` call logs the first look of at most this many rows; the others wait for the next call. A first look queues two writes (the subject index and the transition),
 * and the shared log's queue holds `SHARED_ROW_LOG_QUEUE_MAX` (1000) before it drops writes, the closing snapshot save among them. 250 rows take 500 of the 1000 slots.
 */
export const FIRST_LOOK_PER_CALL = 250

/** The log subject of a row: `owner/repo#N` for a story or epic, the work-graph key (`pr:owner/repo#N`) for a PR, `hand:<threadId>` for a hand thread; null for a row with no number (an env row). */
export function optionIdOf(key: SubjectKey): string | null {
  if (key.startsWith('story:') || key.startsWith('epic:')) return key.slice(key.indexOf(':') + 1)
  // #1268: a hand thread's `hand:<threadId>` key is its own log subject, so `explain hand:<threadId>` can read why it stays open.
  return key.startsWith('pr:') || key.startsWith('hand:') ? key : null
}

/** The log subject a path or action names: a subject key maps through `optionIdOf`; a log subject (`owner/repo#N`) stays as it is. */
export function rowLogSubjectOf(raw: string): string {
  const lower = raw.toLowerCase()
  if (lower.startsWith('story:') || lower.startsWith('epic:') || lower.startsWith('pr:')) return optionIdOf(raw as SubjectKey) ?? raw
  return raw
}

/** STL-3: what may have caused a transition. `op` is an owner press (`ref` is its request id), `webhook` a relay delivery (`ref` is its delivery id); the other kinds are named for the sources that note them later. */
const CauseSchema = z.object({ kind: z.enum(['op', 'webhook', 'sweep', 't3', 'tick', 'ending']), ref: z.string(), at: z.string(), detail: z.string().optional(), actor: z.object({ login: z.string(), type: z.string(), marker: z.boolean() }).optional() })
export type Cause = z.infer<typeof CauseSchema>

/** STL-3: the span a transition was observed in: the previous `observeCore` call (null for the first call on a log) to the entry's own time. */
const WindowSchema = z.object({ since: z.string().nullable(), until: z.string() })

/** Where a cause is noted: a log subject (`owner/repo#N`, `pr:owner/repo#N`), a repo (`owner/repo`), or both. Both match ignoring letter case. */
export interface CauseScope {
  subject?: string
  repo?: string
}

/** STL-3: pending causes kept per subject and per repo (the oldest drop first), and how many of a repo's pending causes one transition lists. */
const CAUSES_PER_SUBJECT = 20
const CAUSES_PER_REPO = 50
const REPO_CAUSES_PER_ROW = 5
/** STL-3: how many recently noted causes the log remembers, so noting one again is a no-op. */
const NOTED_MAX = 1000
/** STL-12: a pending cause stays until a transition for a subject it names takes it, or until it is this old (by the log's clock). */
const CAUSE_MAX_AGE_MS = 10 * 60_000

/** The repo a log subject (`owner/repo#N` or `pr:owner/repo#N`) belongs to, lower case; null for a subject with none (`hand:<threadId>`). */
const repoOfSubject = (subject: string): string | null => /^(?:pr:)?([^#:]+\/[^#:]+)#\d+$/i.exec(subject)?.[1]?.toLowerCase() ?? null

/** A string in a logged request is cut to this many characters, so a pasted answer does not fill the log. */
const ARG_TEXT_MAX = 200
/** #1651: how old a hand thread's identical skipped hold must be before the log writes it again. */
const HAND_HOLD_RELOG_MS = 30 * 60_000

/** A button request and how the row verb answered it. `reason` is a refusal's or fallback's text, `error` a failure's. */
export interface ActionAttempt {
  op: string
  /** #1333: the press's request id, or one the bridge generated when the request had none, so every entry joins to its press. */
  requestId: string
  /** #1333: who pressed. `james` is a button press, `autostart` the bridge's autostart tick, `automation` any other automation step. */
  actor: 'james' | 'autostart' | 'automation'
  /** #1333: what the row showed when the press arrived; absent for an entry written outside a row verb. */
  rowAtClick?: { section: string; label: string; actions: string[] }
  /** #1333: milliseconds from the start of the request to its answer. */
  durationMs: number
  /** #1333: the thread an accepted launch press started or found. */
  resultThreadId?: string
  /** The request's fields beside `op` and `requestId`, strings cut by `logArgs`. */
  args?: Record<string, unknown>
  /** `fallback` (#471): the request was answered, but the action did not take effect; Open's deep-link fallback, which T3 ignores. */
  outcome: 'accepted' | 'fallback' | 'refused' | 'failed'
  httpStatus: number
  reason?: string
  error?: string
}

/** One due automation step and what `perform()` did with it. */
export interface AutomationAttempt {
  rule: string
  outcome: 'sent' | 'skipped' | 'refused' | 'failed'
  detail: string
}

/** Cuts every string in `args` to `ARG_TEXT_MAX` characters and drops the undefined ones (#413). */
export function logArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(args)) {
    if (value === undefined) continue
    out[name] = typeof value === 'string' && value.length > ARG_TEXT_MAX ? `${value.slice(0, ARG_TEXT_MAX)}…` : value
  }
  return out
}

export interface RowLog {
  /** The log's clock, `new Date().toISOString()` unless the log was built with another. A row verb reads it when a press starts, so an attempt sorts before the transitions it caused. */
  now(): string
  /** Loads what the store holds of the log (last snapshots, the automation dedupe, last transition times, this host's autostarts) so a restart logs no phantom change. A store that cannot be read warns once. */
  start(): Promise<void>
  /**
   * Compares each core row that has an option id with the last `core` snapshot logged for it. A transition entry also carries `window` (the previous call's time to the entry's) and `cause` (the pending
   * causes noted for its subject, then the latest 5 of its repo). STL-12: a cause stays pending until a transition for a subject it names takes it (a repo's causes are taken at the end of the call that logged a transition in the repo), or until it is 10 minutes old;
   * a derive that sees no change, or reads T3 as unreadable, leaves it.
   */
  observeCore(rows: readonly Row[]): void
  /**
   * STL-3: notes an event that may cause a change the next `observeCore` call sees. A read stamps a change when it sees it, so events between two reads become one transition: the entry lists candidates and claims no cause.
   * Keeps 20 per subject and 50 per repo in memory, oldest dropped. Noting the same kind, ref and scope again is a no-op. `recordAction` notes an `op` cause for an accepted or fallback press itself,
   * and withdraws the one a refused or failed press had noted at its start.
   */
  noteCause(scope: CauseScope, cause: Cause): void
  /**
   * STL-6: archives one completed check run (layer `ci`, kind `check`) under `subject` (`pr:owner/repo#N`) at `at` (its completion time). The archive alone holds it: the shared store's log has no `ci` layer, so `read`
   * and `explain` never show it. A log built with no archive drops it.
   */
  recordCheck(subject: string, entry: Record<string, unknown>, at: string): void
  /** `at` is when the attempt started (default: now). */
  recordAction(subject: string, attempt: ActionAttempt, at?: string): void
  /** `at` is when the step started (default: now). A `skipped` or `refused` step equal to the subject's previous automation entry of the same rule writes nothing. */
  recordAutomation(subject: SubjectKey, attempt: AutomationAttempt, at?: string): void
  /** Resolves once every write queued so far has reached the store or failed. */
  flush(): Promise<void>
  /** The subject's entries, oldest first by `at`, across every bridge that writes the store; this bridge's queued writes land first. [] when the store cannot be read. */
  read(subject: string): Promise<RowLogEntry[]>
  /** `read` as `<at> <layer> <kind> <summary>` lines. */
  readText(subject: string): Promise<string>
  /** #840: accepted `start` attempts with `args.autostart === true` at or after `since` (an ISO time) that this host wrote. null when the host's autostarts could not be loaded. */
  autostartsSince(since: string): number | null
  /** docketship#1938: each subject's newest `core` transition time, the instant its row last changed. null when the store's times could not be loaded. */
  lastTransitions(): Map<string, string> | null
}

/** What a layer holds of a row. A transition entry is written when a `COMPARED` field differs from the last snapshot logged for the subject and layer. */
type Snapshot = Record<string, unknown>

const COMPARED: Record<'core', readonly string[]> = {
  core: ['section', 'need', 'label', 'actions', 'facts', 'work', 'endingPath', 'state', 'decidedBy', 'prStatus'],
}

/** STL-2: the snapshot fields that name a story or epic row's state and the table row that decided it. A transition line prints both (`decisionParts`). */
const DECISION_FIELDS = ['state', 'decidedBy'] as const
const isDecisionField = (field: string): boolean => DECISION_FIELDS.some((name) => name === field)

/** STL-10: a story in review logs the status of its closing PR. A PR that gates the merge ranks first: a Red or Draft PR keeps the story in PR & CI however green the others are. */
const PR_STATUS_RANK: readonly PrStateName[] = ['Red', 'Draft', 'Checking', 'ClosingClosed', 'NeedsReview', 'Mergeable', 'Auto']

const PR_FACT_STATUS: Readonly<Record<string, PrStateName>> = { 'closing-closed': 'ClosingClosed', draft: 'Draft', red: 'Red', checking: 'Checking', mergeable: 'Mergeable', 'needs-review': 'NeedsReview', auto: 'Auto' }

/** The status of each open PR row in `rows`, by its subject (`owner/repo#N`). */
function prStatusesOf(rows: readonly Row[]): Map<string, PrStateName> {
  const statuses = new Map<string, PrStateName>()
  for (const row of rows) {
    const status = row.kind === 'pr' ? PR_FACT_STATUS[row.state.facts.kind] : undefined
    if (status !== undefined) statuses.set(String(row.key).slice('pr:'.length), status)
  }
  return statuses
}

/** STL-10: the snapshot fields of a story in review: the closing PRs' subjects (`closes`) and the status of the one that gates the merge (`prStatus`; absent when no PR row is known). */
function reviewParts(row: Row, statuses: ReadonlyMap<string, PrStateName>): { closes?: string[]; prStatus?: PrStateName } {
  const facts = row.state.facts
  if (row.kind !== 'story' || facts.kind !== 'in-review') return {}
  const closes = facts.prs.map((pr: PrRef) => `${pr.repo}#${pr.number}`)
  const known = closes.flatMap((subject) => statuses.get(subject) ?? [])
  const prStatus = PR_STATUS_RANK.find((status) => known.includes(status))
  return { closes, ...(prStatus === undefined ? {} : { prStatus }) }
}

// #1075: which path classified an ended thread, the typed `docketship_report` (`report`) or the prose fallback (`prose`); absent when the row has no classified ending.
const endingPathOf = (row: Row): string | undefined => (row.state.kind === 'busy' && row.state.work.kind === 'ended' && 'source' in row.state.work.ending ? row.state.work.ending.source : undefined)

// present.ts appends this to a label while T3 cannot be read, and drops the launch actions. A flip across a T3 blip is not a change of the row.
const UNREADABLE_SUFFIX = ' (T3 unreadable)'

const isUnreadable = (snapshot: Snapshot): boolean => snapshot.t3Unreadable === true || (typeof snapshot.label === 'string' && snapshot.label.endsWith(UNREADABLE_SUFFIX))

const plainLabel = (snapshot: Snapshot): unknown => (typeof snapshot.label === 'string' && snapshot.label.endsWith(UNREADABLE_SUFFIX) ? snapshot.label.slice(0, -UNREADABLE_SUFFIX.length) : snapshot.label)

const coreSnapshot = (row: Row, statuses: ReadonlyMap<string, PrStateName> = new Map()): Snapshot => ({
  section: row.presentation.section,
  need: row.presentation.need ?? null,
  label: row.presentation.label.endsWith(UNREADABLE_SUFFIX) ? row.presentation.label.slice(0, -UNREADABLE_SUFFIX.length) : row.presentation.label,
  ...(row.presentation.label.endsWith(UNREADABLE_SUFFIX) ? { t3Unreadable: true } : {}),
  actions: row.presentation.actions.map((a) => a.op),
  facts: row.state.facts.kind,
  work: row.state.kind === 'busy' ? row.state.work.kind : 'none',
  // STL-5: the row's kind, so a report can tell a story from an epic that visited only states the two machines share. Not a `COMPARED` field: a row never changes kind, and a snapshot saved without it is not a change.
  rowKind: row.kind,
  ...(endingPathOf(row) === undefined ? {} : { endingPath: endingPathOf(row) }),
  ...(row.decided === undefined ? {} : { state: row.decided.state, decidedBy: row.decided.by }),
  ...reviewParts(row, statuses),
})

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

const changedFields = (layer: 'core', before: Snapshot | null, after: Snapshot): string[] => {
  if (before === null) return COMPARED[layer].filter((field) => after[field] !== undefined)
  const readabilityFlipped = isUnreadable(before) !== isUnreadable(after)
  return COMPARED[layer].filter((field) => {
    if (field === 'actions' && readabilityFlipped) return false
    // STL-2: a snapshot saved before the two fields existed has neither, and a row built without `decided` carries neither; that is no change of the row, or every story would log one phantom entry on the first derive of a new build.
    // STL-10: so is `prStatus`, which a story has only while it is in review with a PR row known.
    if ((isDecisionField(field) || field === 'prStatus') && (before[field] === undefined || after[field] === undefined)) return false
    return field === 'label' ? !same(plainLabel(before), plainLabel(after)) : !same(before[field], after[field])
  })
}

/** STL-2: the `state` and `decidedBy` parts of a transition line. A field the transition changed reads `before -> after`; one it left alone reads its value, so every line of a story or epic names both. Empty for a snapshot with neither. */
export function decisionParts(before: Snapshot | null, after: Snapshot): string[] {
  return DECISION_FIELDS.flatMap((field) => {
    const now = after[field]
    if (now === undefined) return []
    const was = before?.[field]
    return before === null || (was !== undefined && !same(was, now)) ? [`${field}: ${show(was)} -> ${show(now)}`] : [`${field}: ${show(now)}`]
  })
}

const oneLine = (text: string): string => text.replace(/\s*\n\s*/g, ' ').trim()

const show = (value: unknown): string => (value === undefined || value === null ? '(none)' : Array.isArray(value) ? `[${value.join(',')}]` : String(value))

const causeText = (cause: Cause): string => `${cause.kind} ${cause.ref}${cause.detail === undefined ? '' : ` (${cause.detail})`}`

/** STL-3: the `window` and `cause` parts of a transition line, read from the entry. A part the entry lacks (one written before STL-3, or an unreadable value) prints nothing. */
export function causeParts(entry: Record<string, unknown>): string[] {
  const window = WindowSchema.safeParse(entry.window)
  const causes = z.array(CauseSchema).safeParse(entry.cause)
  return [
    ...(window.success ? [`window: ${show(window.data.since)} to ${window.data.until}`] : []),
    ...(causes.success ? [`cause: ${causes.data.length === 0 ? '(none)' : causes.data.map(causeText).join(', ')}`] : []),
  ]
}

/** `field: before -> after` for each changed field of a transition, or the op or rule and outcome of an attempt. */
export function rowLogSummary(row: RowLogEntry): string {
  const { entry } = row
  if (row.kind === 'transition' && row.layer === 'core') {
    const before = (entry.before ?? null) as Snapshot | null
    const after = (entry.after ?? {}) as Snapshot
    const changed = changedFields(row.layer, before, after).filter((field) => !isDecisionField(field)).map((field) => oneLine(`${field}: ${show(before?.[field])} -> ${show(after[field])}`))
    return [...changed, ...decisionParts(before, after).map(oneLine), ...causeParts(entry).map(oneLine)].join('; ')
  }
  const what = row.layer === 'action' ? entry.op : entry.rule
  const why = row.layer === 'action' ? (entry.reason ?? entry.error) : entry.detail
  const args = row.layer === 'action' && typeof entry.args === 'object' && entry.args !== null && Object.keys(entry.args).length > 0 ? ` ${JSON.stringify(entry.args)}` : ''
  return oneLine(`${show(what)}${args} ${show(entry.outcome)}${typeof why === 'string' && why !== '' ? `: ${why}` : ''}`)
}

/** One `<at> <layer> <kind> <summary>` line per entry, joined by newlines; the text form of the log. */
export const rowLogText = (entries: readonly RowLogEntry[]): string => entries.map((row) => `${row.at} ${row.layer} ${row.kind} ${rowLogSummary(row)}`).join('\n')

const AUTOSTARTS_LOADED = 1000

/** STL-4: a failing archive warns at most once in this many milliseconds. */
const ARCHIVE_WARN_EVERY_MS = 60_000

/** STL-4: archive appends that may be pending at once. The hub runs with a 512 MB heap, so an archive on a stalled disk must not queue entries without bound: past this many, a new entry is dropped from the archive (never from the store) and counted. */
export const ARCHIVE_PENDING_MAX = 2000

type AutomationMemory = { outcome: string; detail: string; loggedAt: number }

const stringField = (value: unknown, field: string): string | null => {
  const found = typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[field] : undefined
  return typeof found === 'string' ? found : null
}

/** #2132: the log over `store`: every entry is appended to the store's per-subject streams (one stream per subject and layer), and reads come from them. */
export function createRowLog(
  store: StateStore,
  now: () => string = () => new Date(ports().clock.now()).toISOString(),
  host = 'local',
  archive?: RowLogArchive,
  /** docketship#4095: told of each core transition the log writes, with its subject, the row's new snapshot and the entry's time. */
  onTransition?: (subject: string, after: Snapshot, at: string) => void,
  /** docketship#4209: told of the lowercase subjects each `observeCore` call listed, with the call's time, so a wait whose row left the derive can end. docketship#4662: and of each listed row's last readable snapshot, so a row that returns unchanged can open its wait again. */
  onObserved?: (present: ReadonlySet<string>, at: string, snapshots: ReadonlyMap<string, Snapshot>) => void,
): RowLog {
  const shared = createSharedRowLog({ store, warn: (message) => console.warn(message), claimant: host })
  // STL-4: appends to `archive` that have not settled, so `flush` can wait for them; at `ARCHIVE_PENDING_MAX` a new entry is not queued. A failure or a drop warns at most once per `ARCHIVE_WARN_EVERY_MS` by the log's clock and never reaches the store write.
  const archiving = new Set<Promise<void>>()
  let archiveWarnedAt = Number.NEGATIVE_INFINITY
  const archiveFailed = (error: unknown): void => {
    const at = Date.parse(now())
    if (at - archiveWarnedAt < ARCHIVE_WARN_EVERY_MS) return
    archiveWarnedAt = at
    console.warn(`row log: entries are not reaching the archive: ${errorMessage(error)}`)
  }
  // Entries not passed to the archive since the last drop warning, and when that warning was written.
  let archiveDropped = 0
  let dropWarnedAt = Number.NEGATIVE_INFINITY
  const archiveFull = (): void => {
    archiveDropped += 1
    const at = Date.parse(now())
    if (at - dropWarnedAt < ARCHIVE_WARN_EVERY_MS) return
    dropWarnedAt = at
    console.warn(`row log: ${ARCHIVE_PENDING_MAX} archive appends are pending; ${archiveDropped} ${archiveDropped === 1 ? 'entry was' : 'entries were'} not archived since the last warning`)
    archiveDropped = 0
  }
  const archiveEntry = (line: ArchivedEntry): void => {
    if (archive === undefined) return
    if (archiving.size >= ARCHIVE_PENDING_MAX) {
      archiveFull()
      return
    }
    // The executor runs now, so an `append` that throws before it returns a promise becomes a rejection here.
    const pending: Promise<void> = new Promise<void>((resolve) => resolve(archive.append(line)))
      .catch(archiveFailed)
      .finally(() => archiving.delete(pending))
    archiving.add(pending)
  }
  // The last snapshot seen per subject, whether or not it was logged. Loaded by `start`, so a restart does not log a phantom change.
  const last = new Map<string, Snapshot>()
  const automationLast = new Map<string, AutomationMemory>()
  const transitionAt = new Map<string, string>()
  const known = new Set<string>()
  const autostarts: string[] = []
  let timesLoaded = false
  let autostartsLoaded = false
  // A store that stays down warns once, not on each retry.
  let loadWarned = false
  // Rows whose last observation threw, so a row that keeps failing warns once.
  const failing = new Set<string>()
  // STL-3: causes noted since the last `observeCore` call, by lower-case subject and lower-case repo, and when that call started.
  const pendingBySubject = new Map<string, Cause[]>()
  const pendingByRepo = new Map<string, Cause[]>()
  let lastObservedAt: string | null = null
  const automationKey = (subject: string, rule: string): string => `${subject}\u0000${rule}`
  const warn = (what: string, subject: string, error: unknown): void => console.warn(`row log: ${what} for ${subject} not written: ${errorMessage(error)}`)

  const keep = (pending: Map<string, Cause[]>, key: string, cause: Cause, max: number): void => {
    const list = [...(pending.get(key) ?? []), cause]
    pending.set(key, list.slice(-max))
  }

  // Every cause noted recently (whether or not a call listed it), so a press noted at its start and again by `recordAction`, or a redelivered webhook, is listed once.
  const noted = new Set<string>()
  const causeId = (scope: CauseScope, cause: Pick<Cause, 'kind' | 'ref'>): string => [cause.kind, cause.ref, scope.subject?.toLowerCase() ?? '', scope.repo?.toLowerCase() ?? ''].join('\u0000')

  const noteCause = (scope: CauseScope, cause: Cause): void => {
    const id = causeId(scope, cause)
    if (noted.has(id)) return
    noted.add(id)
    const oldest = noted.size > NOTED_MAX ? noted.values().next() : null
    if (oldest !== null && oldest.done !== true) noted.delete(oldest.value)
    if (scope.subject !== undefined) keep(pendingBySubject, scope.subject.toLowerCase(), cause, CAUSES_PER_SUBJECT)
    if (scope.repo !== undefined) keep(pendingByRepo, scope.repo.toLowerCase(), cause, CAUSES_PER_REPO)
  }

  /** A refused or failed press changed nothing, so the `op` cause it noted at its start leaves the pending list; a retry with the same request id notes it again. */
  const withdrawOp = (subject: string, ref: string): void => {
    const key = subject.toLowerCase()
    const pending = pendingBySubject.get(key)
    if (pending !== undefined) pendingBySubject.set(key, pending.filter((cause) => !(cause.kind === 'op' && cause.ref === ref)))
    noted.delete(causeId({ subject }, { kind: 'op', ref }))
  }

  /** STL-12: the causes of `list` that are younger than `CAUSE_MAX_AGE_MS` by the log's clock. */
  const fresh = (list: readonly Cause[]): Cause[] => {
    const nowMs = Date.parse(now())
    return list.filter((cause) => !(nowMs - Date.parse(cause.at) >= CAUSE_MAX_AGE_MS))
  }

  /** STL-12: drops every pending cause older than `CAUSE_MAX_AGE_MS`. */
  const expireCauses = (): void => {
    for (const pending of [pendingBySubject, pendingByRepo]) {
      for (const [key, list] of pending) {
        const kept = fresh(list)
        if (kept.length === 0) pending.delete(key)
        else if (kept.length !== list.length) pending.set(key, kept)
      }
    }
  }

  /** The row's pending causes, then the latest 5 of its repo's; a cause listed for both reads once. */
  const causesOf = (subject: string): Cause[] => {
    const key = subject.toLowerCase()
    const repo = repoOfSubject(key)
    const own = fresh(pendingBySubject.get(key) ?? [])
    const shared = fresh(repo === null ? [] : (pendingByRepo.get(repo) ?? [])).slice(-REPO_CAUSES_PER_ROW)
    const named = new Set(own.map((cause) => `${cause.kind}\u0000${cause.ref}`))
    return [...own, ...shared.filter((cause) => !named.has(`${cause.kind}\u0000${cause.ref}`))]
  }

  // STL-12: the repos that had a transition in the current `observeCore` call; their repo-wide causes are taken when the call ends, so every row of the call lists them.
  const takenRepos = new Set<string>()

  const indexSubject = (subject: string, at: string): void => {
    if (known.has(subject)) return
    known.add(subject)
    shared.enqueue(() => store.putRecords(ROW_LOG_SUBJECT_SET, { [subject]: at }))
  }

  function insert(subject: string, kind: RowLogEntry['kind'], layer: RowLogEntry['layer'], entry: Record<string, unknown>, at: string): void {
    indexSubject(subject, at)
    shared.append(subject, { at, kind, layer, entry })
    archiveEntry({ at, subject, layer, kind, host, entry })
  }

  function observe(subject: string, after: Snapshot, pending: Record<string, unknown>, transitions: Record<string, unknown>, firstLooks: { left: number }, since: string | null, unreadable = false): void {
    const before = last.get(subject) ?? null
    if (before !== null && same(before, after)) return
    // #1335: a read while T3 is unreadable writes nothing and does not replace the last readable snapshot; the next readable read logs its differences from that one. A subject with no snapshot yet still gets its first entry.
    if (unreadable && before !== null) return
    // A first look past the call's budget waits: it is neither in `last` nor in `pending`, so the next call finds the row new again. A change to a row that has a snapshot is never held back.
    if (before === null) {
      if (firstLooks.left <= 0) return
      firstLooks.left -= 1
    }
    // `before` of the next entry is this build, whether or not this build is logged.
    last.set(subject, after)
    if (before === null || changedFields('core', before, after).length > 0) {
      try {
        const at = now()
        // STL-3: a first look has no change to explain, so it lists no cause.
        insert(subject, 'transition', 'core', { before, after, window: { since, until: at }, cause: before === null ? [] : causesOf(subject) }, at)
        onTransition?.(subject, after, at)
        // STL-12: this transition takes the subject's own pending causes.
        pendingBySubject.delete(subject.toLowerCase())
        const repo = repoOfSubject(subject)
        if (repo !== null) takenRepos.add(repo)
        transitionAt.set(subject, at)
        transitions[subject] = at
      } catch (error) {
        warn('core transition', subject, error)
      }
    }
    pending[subject] = after
  }

  /** One row at a time: a row that throws warns once (until it reads again) and the rest are logged. */
  function observeEach<T>(items: readonly T[], nameOf: (item: T) => string, work: (item: T) => void): void {
    try {
      for (const item of items) {
        let name = '(unreadable row)'
        try {
          name = nameOf(item)
          work(item)
          failing.delete(name)
        } catch (error) {
          if (!failing.has(name)) {
            failing.add(name)
            console.warn(`row log: core row ${name} not logged: ${errorMessage(error)}`)
          }
        }
      }
    } catch (error) {
      console.warn(`row log: core rows not logged: ${errorMessage(error)}`)
    }
  }

  function attempt(subject: string, layer: 'action' | 'automation', entry: Record<string, unknown>, at: string): void {
    try {
      insert(subject, 'attempt', layer, entry, at)
    } catch (error) {
      warn(`${layer} attempt`, subject, error)
    }
  }

  const read = async (subject: string): Promise<RowLogEntry[]> => {
    await shared.flush()
    try {
      return await readSharedRowLog(store, subject, (message) => console.warn(message))
    } catch (error) {
      console.warn(`row log: entries of ${subject} not read: ${errorMessage(error)}`)
      return []
    }
  }

  /** Loads what the store holds. A part that cannot be read warns and stays unloaded; the next `autostartsSince` or `lastTransitions` call tries it again. */
  async function load(): Promise<void> {
    // A retry after a failed load keeps what this bridge recorded since: a stored value fills a gap and never replaces a newer one.
    if (!timesLoaded) {
      try {
        const [snapshots, automation, transitions, subjects] = await Promise.all([
          store.getAllRecords(ROW_LOG_SNAPSHOT_SET),
          store.getAllRecords(ROW_LOG_AUTOMATION_SET),
          store.getAllRecords(ROW_LOG_TRANSITION_SET),
          store.getAllRecords(ROW_LOG_SUBJECT_SET),
        ])
        for (const [subject, snapshot] of Object.entries(snapshots)) if (typeof snapshot === 'object' && snapshot !== null && !last.has(subject)) last.set(subject, snapshot as Snapshot)
        for (const [id, value] of Object.entries(automation)) {
          const outcome = stringField(value, 'outcome')
          const detail = stringField(value, 'detail')
          const loggedAt = Date.parse(stringField(value, 'at') ?? '')
          if (outcome !== null && detail !== null && Number.isFinite(loggedAt) && !automationLast.has(id)) automationLast.set(id, { outcome, detail, loggedAt })
        }
        for (const [subject, at] of Object.entries(transitions)) if (typeof at === 'string' && (transitionAt.get(subject) ?? '') < at) transitionAt.set(subject, at)
        for (const subject of Object.keys(subjects)) known.add(subject)
        timesLoaded = true
      } catch (error) {
        if (!loadWarned) console.warn(`row log: saved states not read, the first look at each row will be logged: ${errorMessage(error)}`)
        loadWarned = true
      }
    }
    if (!autostartsLoaded) {
      try {
        for (const at of await readRowLogAutostarts(store, host, AUTOSTARTS_LOADED)) if (!autostarts.includes(at)) autostarts.push(at)
        autostartsLoaded = true
      } catch (error) {
        if (!loadWarned) console.warn(`row log: autostarts not read: ${errorMessage(error)}`)
        loadWarned = true
      }
    }
  }

  let loading: Promise<void> | null = null
  const start = (): Promise<void> => {
    loading ??= load().finally(() => {
      loading = null
    })
    return loading
  }
  const retryUnloaded = (): void => {
    if (!timesLoaded || !autostartsLoaded) void start()
  }

  return {
    now,
    start,
    noteCause,
    observeCore(rows) {
      const calledAt = now()
      expireCauses()
      const since = lastObservedAt
      const snapshots: Record<string, unknown> = {}
      const transitions: Record<string, unknown> = {}
      const firstLooks = { left: FIRST_LOOK_PER_CALL }
      const prStatuses = prStatusesOf(rows)
      observeEach(
        rows,
        (row) => optionIdOf(row.key) ?? String(row.key),
        (row) => {
          const subject = optionIdOf(row.key)
          if (subject !== null) observe(subject, coreSnapshot(row, prStatuses), snapshots, transitions, firstLooks, since, row.state.kind === 'idle' && row.state.t3 === 'unknown')
        },
      )
      lastObservedAt = calledAt
      try {
        const present = new Set<string>()
        const snapshotsOf = new Map<string, Snapshot>()
        for (const row of rows) {
          const subject = optionIdOf(row.key)
          if (subject === null) continue
          present.add(subject.toLowerCase())
          const snapshot = last.get(subject)
          if (snapshot !== undefined) snapshotsOf.set(subject.toLowerCase(), snapshot)
        }
        onObserved?.(present, calledAt, snapshotsOf)
      } catch (error) {
        console.warn(`row log: the observed rows were not passed on: ${errorMessage(error)}`)
      }
      for (const repo of takenRepos) pendingByRepo.delete(repo)
      takenRepos.clear()
      expireCauses()
      if (Object.keys(snapshots).length > 0) shared.enqueueReserved(() => store.putRecords(ROW_LOG_SNAPSHOT_SET, snapshots))
      if (Object.keys(transitions).length > 0) shared.enqueueReserved(() => store.putRecords(ROW_LOG_TRANSITION_SET, transitions))
    },
    recordAction(subject, a, at = now()) {
      attempt(subject, 'action', { ...a }, at)
      // STL-3: an accepted or fallback press may have changed the row; a refused or failed press changed nothing.
      if (a.outcome === 'accepted' || a.outcome === 'fallback') noteCause({ subject }, { kind: 'op', ref: a.requestId, at, detail: a.op })
      else withdrawOp(subject, a.requestId)
      if (a.op === 'start' && a.outcome === 'accepted' && a.args?.autostart === true) {
        autostarts.push(at)
        shared.enqueue(() => appendRowLogAutostart(store, host, at, AUTOSTARTS_LOADED))
      }
    },
    recordAutomation(subject, a, at = now()) {
      const id = optionIdOf(subject)
      if (id === null) return
      const memoryKey = automationKey(id, a.rule)
      const before = automationLast.get(memoryKey) ?? null
      // A step skipped or refused the same way on every derive is one entry, not one per derive. The comparison is per rule, so two rules that alternate each write once.
      if (a.outcome === 'skipped' || a.outcome === 'refused') {
        // #1651: a hand thread's hold repeats for hours, so its identical entry is written again once the previous one is old; `explain` then shows a recent attempt.
        const stale = id.startsWith('hand:') && Date.parse(at) - (before?.loggedAt ?? 0) >= HAND_HOLD_RELOG_MS
        if (before !== null && before.outcome === a.outcome && before.detail === a.detail && !stale) return
      }
      attempt(id, 'automation', { ...a }, at)
      automationLast.set(memoryKey, { outcome: a.outcome, detail: a.detail, loggedAt: Date.parse(at) })
      shared.enqueue(() => store.putRecords(ROW_LOG_AUTOMATION_SET, { [memoryKey]: { outcome: a.outcome, detail: a.detail, at } }))
    },
    recordCheck(subject, entry, at) {
      archiveEntry({ at, subject, layer: 'ci', kind: 'check', host, entry })
    },
    flush: async () => {
      await Promise.all([shared.flush(), ...archiving])
    },
    read,
    readText: async (subject) => rowLogText(await read(subject)),
    autostartsSince: (since) => {
      retryUnloaded()
      return autostartsLoaded ? autostarts.filter((at) => at >= since).length : null
    },
    lastTransitions: () => {
      retryUnloaded()
      return timesLoaded ? new Map(transitionAt) : null
    },
  }
}
