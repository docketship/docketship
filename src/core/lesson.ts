// docketship#4071 (reqts/lessons.md § State machine): a lesson's state and its next deadline, derived from the lesson row, the ledger and policy. Pure: `now` is an argument and nothing here reads a clock or does I/O.
// A lesson's state changes by a deadline, never by a scan: each result carries the one instant at which the state next changes (`deadlineAt`), so the hub indexes it like `rows.deadline_at` and looks only at lessons whose instant has passed.
import type { LessonFacts, LessonStoredState } from '../ports/lesson-store.js'
import type { PolicySnapshot, PrRef } from './model.js'

export const DAY_MS = 86_400_000

/** A `proposed` lesson no second thread sighted within this long retires as idle. */
const PROPOSED_TTL_MS = 30 * DAY_MS
/** An `active` lesson no brief carried or fetched for this long retires as idle. */
const IDLE_MS = 90 * DAY_MS
/** A `promoting` lesson whose rule PR has not merged this long after the Promote click shows "Promote PR stale". */
export const PROMOTING_STALE_MS = 14 * DAY_MS
/** docketship#4855: a promote thread that has opened no rule PR this long after its launch gives its lesson back to the Promote card. */
export const PROMOTE_THREAD_MS = 24 * 3_600_000

/** `harmed >= 3` and `harmed * 2 >= helped` retires an active lesson. */
const HARMED_RETIRE_MIN = 3
/** A `proposed` lesson sighted by this many distinct threads becomes active. */
const ACTIVE_AFTER_THREADS = 2

/** Policy `lesson_promote_after`: an active lesson with `helped` credits over `stories` distinct stories and 0 harmed is promotable. */
export interface LessonPolicy {
  promoteAfter: { helped: number; stories: number }
}
export const DEFAULT_LESSON_POLICY: LessonPolicy = { promoteAfter: { helped: 5, stories: 3 } }

/** docketship#4585: the policy of a lesson's repo: the repo's `lesson_promote_after`, else the default. */
export function lessonPolicyOf(snapshot: PolicySnapshot, repo: string): LessonPolicy {
  const promoteAfter = snapshot.repos[repo.toLowerCase()]?.lessonPromoteAfter
  return promoteAfter === undefined ? DEFAULT_LESSON_POLICY : { promoteAfter }
}

/** The lowest `helped` threshold of the default and every repo. The store's card query drops an active lesson below it, and each lesson it returns is then held to its own repo's threshold. */
export function lowestPromoteHelped(snapshot: PolicySnapshot): number {
  return Math.min(DEFAULT_LESSON_POLICY.promoteAfter.helped, ...Object.values(snapshot.repos).flatMap((repo) => repo.lessonPromoteAfter?.helped ?? []))
}

/** The lesson row's own fields plus two counts the caller reads from `lesson_events`. `lastUsedAt` and `createdAt` are epoch milliseconds. */
export interface LessonRowFacts {
  state: LessonStoredState
  seen: number
  helped: number
  harmed: number
  createdAt: number
  lastUsedAt: number | null
  /** Distinct `thread_id`s among the lesson's sightings. A thread that sights the lesson twice counts once. */
  distinctThreads: number
  /** Distinct `story` values among the lesson's `helped` events. */
  distinctStories: number
}

/** What the launch ledger and the rule PR say about the lesson; each field is null until that event happened. */
export interface LessonLedger {
  /** docketship#4855: the one promote thread the hub started for the lesson. Absent reads as null. */
  launch?: { since: number; deadline: number } | null
  promotion: { pr: PrRef; since: number; outcome: 'open' | 'merged' | 'closed'; rulePath: string | null } | null
  supersededBy: { by: string; at: number } | null
  retired: { why: 'harmed' | 'idle' | 'owner'; at: number } | null
}

export type LessonState =
  | { kind: 'proposed'; seen: number }
  | { kind: 'active'; helped: number; harmed: number; lastUsedAt: number }
  | { kind: 'promotable'; helped: number; harmed: number; /** The rule PR that stayed open past its deadline; the row shows "Promote PR stale". */ stalePr?: PrRef }
  | { kind: 'promoting'; /** Null while the promote thread has not opened its rule PR. */ pr: PrRef | null; since: number; deadline: number }
  | { kind: 'promoted'; pr: PrRef; rulePath: string }
  | { kind: 'superseded'; by: string; at: number }
  | { kind: 'retired'; why: 'harmed' | 'idle' | 'owner'; at: number }

export interface LessonDerivation {
  state: LessonState
  /** The value the `state` column holds after this derivation (`promotable` is never stored). The caller writes it when it differs from the row's. */
  storedState: LessonStoredState
  /** The instant, epoch milliseconds, at which this state next changes; null for a terminal state. */
  deadlineAt: number | null
}

function assertNever(value: never): never {
  throw new Error(`unhandled lesson state: ${JSON.stringify(value)}`)
}

function derived(state: LessonState, storedState: LessonStoredState, deadlineAt: number | null): LessonDerivation {
  return { state, storedState, deadlineAt }
}

function deriveProposed(row: LessonRowFacts, ledger: LessonLedger, policy: LessonPolicy, now: number): LessonDerivation {
  if (row.distinctThreads >= ACTIVE_AFTER_THREADS) return deriveActive({ ...row, state: 'active' }, policy, now)
  const expiresAt = row.createdAt + PROPOSED_TTL_MS
  if (now >= expiresAt) return derived({ kind: 'retired', why: 'idle', at: expiresAt }, 'retired', null)
  return derived({ kind: 'proposed', seen: row.seen }, 'proposed', expiresAt)
}

function deriveActive(row: LessonRowFacts, policy: LessonPolicy, now: number): LessonDerivation {
  if (row.harmed >= HARMED_RETIRE_MIN && row.harmed * 2 >= row.helped) return derived({ kind: 'retired', why: 'harmed', at: now }, 'retired', null)
  const idleAt = (row.lastUsedAt ?? row.createdAt) + IDLE_MS
  if (now >= idleAt) return derived({ kind: 'retired', why: 'idle', at: idleAt }, 'retired', null)
  const { helped, stories } = policy.promoteAfter
  if (row.helped >= helped && row.distinctStories >= stories && row.harmed === 0) {
    return derived({ kind: 'promotable', helped: row.helped, harmed: row.harmed }, 'active', idleAt)
  }
  return derived({ kind: 'active', helped: row.helped, harmed: row.harmed, lastUsedAt: row.lastUsedAt ?? row.createdAt }, 'active', idleAt)
}

function derivePromoting(row: LessonRowFacts, ledger: LessonLedger, policy: LessonPolicy, now: number): LessonDerivation {
  const promotion = ledger.promotion
  if (promotion === null) {
    const launch = ledger.launch ?? null
    // docketship#4855: a promote thread is writing the rule PR. As with an open PR, neither a later credit nor 90 idle days takes the lesson from it before its deadline.
    if (launch !== null && now < launch.deadline) return derived({ kind: 'promoting', pr: null, since: launch.since, deadline: launch.deadline }, 'promoting', launch.deadline)
    // No promotion record and no thread at work: nothing opened a PR, so the lesson is active with its counters.
    return deriveActive({ ...row, state: 'active' }, policy, now)
  }
  if (promotion.outcome === 'merged') return derived({ kind: 'promoted', pr: promotion.pr, rulePath: promotion.rulePath ?? '' }, 'promoted', null)
  if (promotion.outcome === 'closed') return deriveActive({ ...row, state: 'active' }, policy, now)
  const deadline = promotion.since + PROMOTING_STALE_MS
  // docketship#4075: while the rule PR is open the owner has to act on it, so neither a later `harmed` credit nor 90 idle days takes the card away. A `promoting` lesson is in no brief, so it would go idle.
  if (now >= deadline) return derived({ kind: 'promotable', helped: row.helped, harmed: row.harmed, stalePr: promotion.pr }, 'active', null)
  return derived({ kind: 'promoting', pr: promotion.pr, since: promotion.since, deadline }, 'promoting', deadline)
}

/** The lesson's state and next deadline at `now`. */
export function deriveLesson(row: LessonRowFacts, ledger: LessonLedger, policy: LessonPolicy, now: number): LessonDerivation {
  switch (row.state) {
    case 'proposed': return deriveProposed(row, ledger, policy, now)
    case 'active': return deriveActive(row, policy, now)
    case 'promoting': return derivePromoting(row, ledger, policy, now)
    case 'promoted': return derived({ kind: 'promoted', pr: ledger.promotion?.pr ?? { repo: '', number: 0, url: '' }, rulePath: ledger.promotion?.rulePath ?? '' }, 'promoted', null)
    case 'superseded': return derived({ kind: 'superseded', by: ledger.supersededBy?.by ?? '', at: ledger.supersededBy?.at ?? row.createdAt }, 'superseded', null)
    case 'retired': return derived({ kind: 'retired', why: ledger.retired?.why ?? 'owner', at: ledger.retired?.at ?? row.lastUsedAt ?? row.createdAt }, 'retired', null)
    default: return assertNever(row.state)
  }
}

/** docketship#4075: `LessonFacts` as the derivation reads it, so the CLI can pass a lesson the hub answered (which has no `seq`). */
type StoredLessonFacts = Omit<LessonFacts, 'lesson' | 'launch'> & { launch?: LessonFacts['launch'] } & { lesson: Pick<LessonFacts['lesson'], 'state' | 'seen' | 'helped' | 'harmed' | 'createdAt' | 'lastUsedAt' | 'repo' | 'title'> }

/** docketship#4075: `deriveLesson` over a stored lesson at its repo's policy (`lessonPolicyOf`). `distinctThreads` counts only toward a `proposed` lesson, which owes no row, so it reads 0. */
export function deriveStored({ lesson, distinctStories, promotion, launch = null }: StoredLessonFacts, policy: LessonPolicy, now: number): LessonDerivation {
  const { state, seen, helped, harmed, createdAt, lastUsedAt } = lesson
  return deriveLesson({ state, seen, helped, harmed, createdAt, lastUsedAt, distinctThreads: 0, distinctStories }, { promotion, launch, supersededBy: null, retired: null }, policy, now)
}

/** docketship#4076: the state a lesson's line shows on the story row and the Lessons page: the stored state, or `promotable` for a lesson of one repo that is past the threshold (a `*` lesson has no repo to hold a rule file). */
export function shownState(facts: StoredLessonFacts, policy: LessonPolicy, now: number): LessonState['kind'] {
  return facts.lesson.repo !== '*' && deriveStored(facts, policy, now).state.kind === 'promotable' ? 'promotable' : facts.lesson.state
}

/** The fields of a lesson's `source` a reader shows: `{thread, pr, run}` from the curator, `{file, heading}` from the MISTAKES.md backfill. Any other shape reads as empty. */
export function lessonSourceOf(source: unknown): { thread: string | null; pr: number | null; file: string | null } {
  const fields: Record<string, unknown> = typeof source === 'object' && source !== null ? Object.fromEntries(Object.entries(source)) : {}
  return { thread: typeof fields.thread === 'string' ? fields.thread : null, pr: typeof fields.pr === 'number' ? fields.pr : null, file: typeof fields.file === 'string' ? fields.file : null }
}

/** A long thread id (`dk.<base64 key>.<uuid>`) reads as its first and last characters. */
export const shortThreadId = (id: string): string => (id.length <= 16 ? id : `${id.slice(0, 3)}…${id.slice(-8)}`)

/**
 * docketship#4855: true when the hub owes the lesson its one automatic Promote: it is past the threshold, and neither a promote thread nor a rule PR has ever been started for it. A lesson that comes back
 * to the threshold after one of those shows its Promote card. Whether the lesson's repo auto-promotes at all is the caller's to ask.
 */
export function autoPromoteDue(facts: StoredLessonFacts, policy: LessonPolicy, now: number): boolean {
  if (facts.lesson.repo === '*' || facts.promotion !== null || (facts.launch ?? null) !== null) return false
  return deriveStored(facts, policy, now).state.kind === 'promotable'
}

/**
 * docketship#4855: the due lessons that get a promote thread now, in the order given. Each takes one slot: of the hourly budget (null: no rate set), of the thread cap, and of its repo's
 * autostart max (`repoMax`, null for a repo that does not auto-promote), which counts the threads the repo already runs.
 */
export function pickLessonPromotes<T extends { repo: string }>(input: {
  due: readonly T[]
  slotBudget: number | null
  maxThreads: number
  running: { total: number; inRepo(repo: string): number }
  repoMax(repo: string): number | null
}): T[] {
  let slots = Math.min(input.maxThreads - input.running.total, input.slotBudget ?? Number.POSITIVE_INFINITY)
  const taken = new Map<string, number>()
  const picks: T[] = []
  for (const one of input.due) {
    if (slots <= 0) break
    const repo = one.repo.toLowerCase()
    const max = input.repoMax(repo)
    const mine = taken.get(repo) ?? 0
    if (max === null || input.running.inRepo(repo) + mine >= max) continue
    taken.set(repo, mine + 1)
    picks.push(one)
    slots -= 1
  }
  return picks
}

/**
 * docketship#4075: the row a stored lesson owes at `now`, or null: only a `promotable` or `promoting` lesson of one repo has one. A `*` lesson has no repo to hold a rule file.
 * `autoPromotes` is whether the lesson's repo promotes with no press (docketship#4855): a lesson still due its automatic Promote then waits as queued.
 */
export function owedRow(facts: StoredLessonFacts, policy: LessonPolicy, now: number, autoPromotes = false): { derivation: LessonDerivation; presentation: LessonPresentation } | null {
  if (facts.lesson.repo === '*') return null
  const derivation = deriveStored(facts, policy, now)
  const presentation = presentLesson(derivation.state, facts.lesson.title, autoPromotes && autoPromoteDue(facts, policy, now))
  return presentation.section === 'lessons-page' ? null : { derivation, presentation }
}

// --- Presentation (reqts/lessons.md § Where a Promote row sits) ---

type LessonSection = 'needs-you' | 'waiting' | 'lessons-page'
type LessonAction = 'promote' | 'retire' | 'accept' | 'open-lesson' | 'open-evidence' | 'open-pr'

export interface LessonPresentation {
  section: LessonSection
  need?: 'promote'
  label: string
  actions: readonly LessonAction[]
}

/** A row that waits on the hub or its promote thread: nothing for the owner to decide. */
const waitingOnPromote = (label: string): LessonPresentation => ({ section: 'waiting', label, actions: ['retire', 'open-lesson', 'open-evidence'] })

/** A lesson in `proposed` or `active` has no row: the Lessons page lists it. The Accept button sits on `proposed`, Retire on `active`. `queued`: the hub will promote this lesson itself. */
export function presentLesson(state: LessonState, title: string, queued = false): LessonPresentation {
  switch (state.kind) {
    case 'proposed': return { section: 'lessons-page', label: `Proposed: seen ${state.seen}`, actions: ['accept'] }
    case 'active': return { section: 'lessons-page', label: `Active: helped ${state.helped}, harmed ${state.harmed}`, actions: ['retire'] }
    case 'promotable': return queued ? waitingOnPromote(`Promote queued: ${title}`) : {
      section: 'needs-you',
      need: 'promote',
      label: state.stalePr === undefined ? `Promote to rule: ${title}` : `Promote PR stale: ${title}`,
      actions: ['promote', 'retire', 'open-lesson', 'open-evidence'],
    }
    case 'promoting': return state.pr === null ? waitingOnPromote(`Promote thread running: ${title}`) : { section: 'waiting', label: `Rule PR open: #${state.pr.number}`, actions: ['open-pr'] }
    case 'promoted': return { section: 'lessons-page', label: `Promoted: ${state.rulePath}`, actions: ['open-pr'] }
    case 'superseded': return { section: 'lessons-page', label: `Superseded by ${state.by}`, actions: ['open-lesson'] }
    case 'retired': return { section: 'lessons-page', label: `Retired: ${state.why}`, actions: ['open-lesson'] }
    default: return assertNever(state)
  }
}
