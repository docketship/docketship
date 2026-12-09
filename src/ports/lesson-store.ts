// docketship#4070: the lessons a hub keeps in its SQLite store (reqts/lessons.md § Tables). `text`, `title`, `repo`, `paths`, `source`, `supersedes` and `created_at` never change after an insert; code alone
// moves `state`, the counters, `last_used_at` and `deadline_at`. The store keeps the `state` it is given (#4071 derives it) and leaves the counters at their start values (#4074 moves them).
import type { PrRef } from '../core/model.js'

/** docketship#4076: the lessons one thread's brief carried for a story, each with when that thread last fetched it (epoch milliseconds; null: it never did). */
export interface CarriedBrief {
  threadId: string
  lessons: Array<LessonFacts & { fetchedAt: number | null }>
}

/** The values the stored `state` column holds. `promotable` is derived from `active` plus counters and never stored. */
export const LESSON_STORED_STATES = ['proposed', 'active', 'promoting', 'promoted', 'superseded', 'retired'] as const
export type LessonStoredState = (typeof LESSON_STORED_STATES)[number]

/** docketship#4075: why a lesson was retired; null for a lesson that is not retired, or one a PATCH retired with no reason. */
export type LessonRetiredWhy = 'harmed' | 'idle' | 'owner'

/** docketship#4075: the rule PR a Promote opened, one per lesson (a later Promote replaces it). `since` is when Promote last ran, epoch milliseconds. */
export interface LessonPromotion {
  pr: PrRef
  rulePath: string
  since: number
  outcome: 'open' | 'merged' | 'closed'
}

/**
 * docketship#4855: the one promote thread the hub started for a lesson. `since` and `deadline` are epoch milliseconds; a lesson with no rule PR at `deadline` shows its Promote card.
 * `threadId` is null when every launch of the thread failed.
 */
export interface LessonLaunch {
  threadId: string | null
  rulePath: string
  branch: string
  since: number
  deadline: number
}

/** A lesson with what the row derivation reads besides the lesson's own columns. */
export interface LessonFacts {
  lesson: Lesson
  /** Distinct `story` values among the lesson's `helped` events. */
  distinctStories: number
  promotion: LessonPromotion | null
  launch: LessonLaunch | null
}

export interface Lesson {
  /** `L-` plus the row's decimal `rowid`: `L-1`, `L-41`. */
  id: string
  text: string
  title: string
  /** `owner/repo`, or `*` for a cross-repo lesson. */
  repo: string
  paths: string[]
  /** `{thread, pr, run}` or `{file, heading}`; the shape is the writer's. */
  source: unknown
  state: LessonStoredState
  seen: number
  helped: number
  harmed: number
  supersedes: string | null
  /** docketship#4366: the id of the row that replaced this one, set when the row turns `superseded`; null before. Unlike `supersedes`, it is written after the insert and so is not append-only. */
  supersededBy: string | null
  retiredWhy: LessonRetiredWhy | null
  createdAt: number
  lastUsedAt: number | null
  deadlineAt: number | null
  seq: number
}

interface LessonInput {
  text: string
  title: string
  repo: string
  paths: readonly string[]
  source: unknown
  state: LessonStoredState
  supersedes?: string
  /** The insert time, epoch milliseconds. The caller supplies it; the store reads no clock. */
  now: number
}

interface LessonFilter {
  repo?: string
  state?: LessonStoredState
  limit: number
  skip: number
}

export interface LessonStore {
  /**
   * Inserts a lesson, or, when a row with the same `text` and `repo` exists, adds 1 to that row's `seen` and returns it (`created` false). One `BEGIN IMMEDIATE` transaction either way; an insert also writes
   * the row's `lessons_fts` entry.
   * docketship#4223: an insert with `supersedes` also sets that row `superseded`, in the same transaction, when it is a `proposed` or `active` row of the same repo. Otherwise the new row stores no `supersedes`,
   * so a stored pointer always names a row this insert replaced. The replaced row's `supersededBy` names the new row.
   * docketship#4366: a repeat of a stored text whose `supersedes` names such a row closes that row too (`supersededBy` is the stored row's id), and a stored row that is `superseded` or `retired` reopens as `proposed`.
   * A repeat whose `supersedes` names any other row moves no other row.
   */
  add(input: LessonInput): { lesson: Lesson; created: boolean }
  /**
   * docketship#4366: a curator add that repeated the row `replacedBy` contradicted the row `id`. Sets `id` `superseded` and records `replacedBy` in its `supersededBy`, in one `BEGIN IMMEDIATE` transaction, when
   * `id` is a `proposed` or `active` row of the same repo as `replacedBy` and not that row. Returns the closed row; undefined (and nothing written) for any other pair.
   */
  supersede(id: string, replacedBy: string): Lesson | undefined
  get(id: string): Lesson | undefined
  /** Lessons in ascending id order (insert order), filtered by repo and state; `total` counts the matches before `limit` and `skip`. */
  list(filter: LessonFilter): { lessons: Lesson[]; total: number }
  /** docketship#4076: every `(lesson, story, thread)` a launch's brief carried, once each. `lesson carried --check` reads it; no row derivation does. */
  carriedBriefs(): Array<{ lessonId: string; story: string; threadId: string }>
  /** Stores `state` on the row; undefined when no row has `id`. */
  setState(id: string, state: LessonStoredState): Lesson | undefined
  /** docketship#4072: same-repo lessons that are not retired or superseded and share a word with `match` (an FTS5 MATCH expression), best bm25 rank first, at most `limit`. Reads the `lessons_fts` index; no scan of the table. */
  candidates(repo: string, match: string, limit: number): Lesson[]
  /** docketship#4073: the `active` lessons of `repo` (any case) or of `*` that `match` (an FTS5 MATCH expression) finds, best bm25 rank first and equal ranks in id order, at most `limit`. Reads the `lessons_fts` index; no scan of the table. */
  matching(repo: string, match: string, limit: number): Lesson[]
  /** docketship#4073: one use of the lesson's full text. Sets `last_used_at` and appends a `fetched` event naming the thread (null: the caller named none), in one `BEGIN IMMEDIATE` transaction. Undefined when no row has `id`. */
  fetched(id: string, input: { threadId: string | null; now: number }): Lesson | undefined
  /**
   * docketship#4072: one thread sighted the lesson. Appends a `seen` event naming the thread and, when `bumpSeen`, adds 1 to `seen`, in one `BEGIN IMMEDIATE` transaction. `distinctThreads` counts the distinct
   * `thread_id`s among the lesson's `seen` events, the input `deriveLesson` reads. Undefined when no row has `id`.
   */
  sight(id: string, input: { threadId: string; now: number; bumpSeen: boolean }): { lesson: Lesson; distinctThreads: number } | undefined
  /** docketship#4075: the lesson with its distinct helped stories and its rule PR; undefined when no row has `id`. */
  facts(id: string): LessonFacts | undefined
  /** docketship#4075: every lesson that can owe a row: `promoting` ones, and `active` ones with at least `minHelped` credits, in id order. A `*` lesson owes none, so it is left out. */
  cardFacts(minHelped: number): LessonFacts[]
  /** docketship#4075: whether another lesson of `repo` (any case) has an open rule PR that adds `rulePath`. */
  rulePathHeld(repo: string, rulePath: string, exceptId: string): boolean
  /** docketship#4075: a number that grows with every lesson write, so a reader knows when its derived rows are old. */
  version(): number
  /**
   * docketship#4075: stores the rule PR as the lesson's promotion and sets it `promoting` until `deadlineAt`, in one `BEGIN IMMEDIATE` transaction. Undefined, and nothing written, when no row has `id` or the
   * lesson is no longer `active` or `promoting`: the curator or a PATCH closed it while the PR was being opened.
   */
  promoting(id: string, input: { pr: PrRef; rulePath: string; since: number; deadlineAt: number }): LessonFacts | undefined
  /** docketship#4855: every lesson, in any state, whose promote thread has no rule PR recorded yet, in id order. A lesson retired or superseded while its thread worked is one, so its PR can be closed. */
  promoteThreadsAwaitingPr(): Array<LessonFacts & { launch: LessonLaunch }>
  /**
   * docketship#4855: records the lesson's one promote thread and sets it `promoting` until the thread's deadline, in one `BEGIN IMMEDIATE` transaction. A lesson no longer `active` keeps its state and
   * answers undefined, and its thread is still recorded, so the thread's PR is found. Undefined, and nothing written, when no row has `id`.
   */
  promoteThread(id: string, launch: LessonLaunch): LessonFacts | undefined
  /**
   * docketship#4855: counts one failed launch of the lesson's promote thread. The failure that reaches `limit` records a thread with no id whose deadline is now, so the lesson is not launched again and
   * shows its Promote card. Returns true for that failure.
   */
  promoteThreadFailed(id: string, input: { rulePath: string; branch: string; now: number; limit: number }): boolean
  /**
   * docketship#4075: the rule PR `number` of `repo` (any case) closed. Merged: its lesson reads `promoted`, whatever its state was. Closed unmerged: a `promoting` lesson returns to `active` with its counters.
   * One `BEGIN IMMEDIATE` transaction. Returns the ids of the lessons whose promotion this PR is; empty for any other PR.
   */
  prClosed(repo: string, number: number, merged: boolean, head?: { ref: string; url: string }): string[]
  /** docketship#4075: sets the lesson `retired` with its reason, in one `BEGIN IMMEDIATE` transaction. Undefined when no row has `id`. */
  retire(id: string, input: { why: LessonRetiredWhy }): Lesson | undefined
  /** docketship#4074: the brief of a launch carried these lessons. Appends one `carried` event per existing id (naming the thread and the story subject key) and sets each row's `last_used_at`, in one `BEGIN IMMEDIATE` transaction. */
  carried(ids: readonly string[], input: { threadId: string; story: string; now: number }): void
  /** docketship#4074: the distinct ids of the lessons any launch of `story` (a subject key) carried, in id order. Reads `lesson_events` through its `(lesson_id, kind)` index; no scan of the lessons table. */
  carriedFor(story: string): string[]
  /**
   * docketship#4076: the brief the story's row shows: the one `threadId` was given when it carried a lesson for `story`, else the latest brief that did; its lessons in id order. Undefined when no brief of the
   * story carried one. Reads `lesson_events` by its `(story, kind)` and `(lesson_id, kind)` indexes.
   */
  carriedBrief(story: string, threadId: string | null): CarriedBrief | undefined
  /**
   * docketship#4074: the story's PR merged clean. Adds 1 to `helped` on each lesson `carriedFor(story)` names that has no `helped` event for `story`, and appends that event, in one `BEGIN IMMEDIATE` transaction:
   * a second call for the same story changes nothing. Returns the ids credited by this call.
   */
  credit(story: string, input: { now: number }): string[]
  /**
   * docketship#4074: the curator named the lesson as followed and then corrected in a thread. Adds 1 to `harmed` and appends a `harmed` event naming the thread, unless a `harmed` event for that lesson and thread
   * exists. `bumped` is false for that repeat. Undefined when no row has `id`.
   */
  harm(id: string, input: { threadId: string; now: number }): { lesson: Lesson; bumped: boolean } | undefined
}

/** What a settled thread's curator run ended with (docketship#4072). */
export type CuratorOutcome =
  | { kind: 'empty' }
  | { kind: 'failed'; message: string }
  | { kind: 'learned'; inserted: string[]; seen: string[]; harmed: Array<{ id: string; reason: string }> }

/** One settled thread's curator run. `pending` is written before the model call, `final` after the merge, a failure included: a hub restart runs a pending run again and never a final one. */
export interface CuratorRun {
  state: 'pending' | 'final'
  /** The hash of the model input (`curatorInputHash`); null before the input is built or when there was nothing to send. */
  inputHash: string | null
  outcome: CuratorOutcome | null
  /** When the run was last written, epoch milliseconds. */
  at: number
}

export interface CuratorRunStore {
  get(threadId: string): CuratorRun | undefined
  put(threadId: string, run: CuratorRun): void
  /** The thread ids whose run is still `pending`, ascending. */
  pending(): string[]
  /** The stored model reply for an input hash, or undefined: the model call is keyed by its input (reqts/lessons.md, Curator step 5). */
  reply(inputHash: string): unknown
  putReply(inputHash: string, reply: unknown, at: number): void
}
