// Row lifecycle (reqts/row-lifecycle.md §2, §6, §7): reads T3's statev2.sqlite read-only into `ThreadFacts`.
// Writes nothing to T3. A database that cannot be read becomes a `SourceProblem`, never a thrown error.

import { existsSync } from 'node:fs'
import { hashOf } from '../../../../src/core/hash.js'
import { ports } from '../../../../src/ports/index.js'
import { reduceMessageText } from '../../../../src/core/message-text.js'
import { parseAsk, type Ask } from '../../../../src/core/ask.js'
import { GOAL_LINE, RUN_STATUSES, SUBAGENT_DONE_STATUSES, isSettledRun } from '../../../../src/core/model.js'
import { nodeGitRunner } from '../../../../src/producer/common/git.js'
import { worktreeHolderLookup } from '../../../../src/launch/worktree.js'
import { queryThreadSeen, recordsOpensQuery, cancelledUserInputQuery, defaultT3DbPath, dkThreadsQuery, projectRootProbeQuery, goalMessagesQuery, latestItemQuery, oldOpenThreadsQuery, openT3Db, openToolsQuery, answeredRequestQuery, userMessageSourcesQuery, pendingUserInputQuery, projectionColumnsQuery, questionItemQuery, recentMessagesQuery, recentThreadsQuery, runsQuery, subagentsQuery, withT3Db, type T3Query } from '../../../../src/t3/db.js'
import type { CancelledUserInput, MessageFacts, OpenQuestion, OpenTool, PullRequestLink, RunFacts, RunStatus, SourceProblem, SubagentFacts, T3Snapshot, ThreadFacts } from '../../../../src/core/model.js'

import { errorMessage } from '../../../../src/util/errors.js'
import { HUB_ANSWER_MARKS } from '@docketship/contracts'
import { decodeThreadFacts } from '../../../../src/t3/thread-facts-decode.js'
/** The slice of `DatabaseSync` this module uses; tests inject a stand-in. */
interface T3Db {
  prepare(sql: string): { all(...params: Array<string | number>): unknown[] }
  close(): void
}

export interface T3SourceOptions {
  dbPath?: string
  warn?: (message: string) => void
  now?: () => Date
  /** Opens the database; default: `DatabaseSync` read-only with a 250 ms busy timeout. */
  open?: (path: string) => T3Db
  /** The path where `branch` is checked out, given a thread's missing worktree `path`; default: `git worktree list` run beside it. */
  worktreeHolder?: (path: string, branch: string, repoDir?: string | null) => string | null
  /** Whether a thread's worktree path exists; default: `existsSync`. */
  pathExists?: (path: string) => boolean
  /** #2066: how often a read takes the whole window again instead of the changed threads. Default 60 s (`FULL_READ_EVERY_MS`); the agent passes 5 minutes. */
  fullReadEveryMs?: number
  /** #2745: cut the text no rule reads from each thread's messages as they are read (`reduceMessageText`), so the source and every frame built from it hold the cut text. Default: whole text. */
  reduceMessageText?: boolean
}

/** What the last `snapshot()` could not parse: one zod path per field, such as `threads.1.messages.0.role`. */
interface T3Health {
  problems: string[]
}

export interface T3Source {
  snapshot(whileOpen?: (db: T3Db, snapshot: T3Snapshot & { full?: boolean }) => void): T3Snapshot & { full?: boolean } // docketship#4022: `full` is true when this read took the whole window. `whileOpen` runs on the same handle and read transaction after a good read, so the caller's own queries open nothing.
  health(): T3Health
}

/** A thread as read from the database, before `ThreadFactsSchema` checks it: a message role is still any string. */
interface RawThread {
  threadId: string
  createdAt: string
  updatedAt: string
  settledAt: string | null
  archivedAt: string | null
  deletedAt: string | null
  lastVisitedAt: string | null
  /** docketship#3231: `payload.pinnedAt`. */
  pinnedAt: string | null
  /** docketship#3231: `payload.autoSettleDisabledAt`. */
  autoSettleDisabledAt: string | null
  /** docketship#5286: `payload.snoozedUntil`. */
  snoozedUntil: string | null
  /** docketship#5398: `openedAtOf` of a `dk.` thread. */
  openedAt?: string | null
  /** docketship#5286: `ownerInputOf` of a `dk.` thread. */
  ownerTyped?: boolean
  serverUserMessages?: string[]
  branch: string | null
  /** `payload.worktreePath`; `parseThreads` turns an absent one into `missingWorktree`. */
  worktreePath: string | null
  /** The thread's project checkout (`projection_projects.workspace_root`), where git runs to restore a missing worktree. */
  projectRoot?: string | null
  missingWorktree?: { path: string; checkedOutAt: string | null; repoDir?: string }
  relationshipToParent: string | null
  parentThreadId: string | null
  pullRequests: PullRequestLink[]
  runs: RunFacts[]
  messages: Array<Omit<MessageFacts, 'role'> & { role: string }>
  /** Any finished assistant message of the thread, inside the message window or not, carries a GOAL line. */
  goalLineSeen: boolean
  openUserInput: string | null
  /** docketship#3625: the pending request's questions that carry 2 or more options. */
  openQuestions?: OpenQuestion[]
  /** docketship#2958: the newest `docketship_ask` block among the thread's messages, read before `reduceMessageText` cuts their text. */
  openAsk?: Ask | null
  cancelledUserInput?: CancelledUserInput | null
  subagents: SubagentFacts[]
  openTool?: OpenTool | null
  latestItemAt?: string | null
}

/** The normal reads keep a thread updated inside this window (and every `dk.` thread). */
const WINDOW_MS = 14 * 24 * 60 * 60_000
const MESSAGES_PER_THREAD = 6
const CHUNK = 400
/** #896: a read after the first selects the threads updated since the last one; this often it reads the whole window again. */
const FULL_READ_EVERY_MS = 60_000
/** #896: a delta read starts this far before the newest `updated_at` it has seen, so a write that lands in the same second is not missed. */
const OVERLAP_MS = 2_000
/** #896: a subagent in none of these states may still change without its thread's `updated_at` moving. */
const SETTLED_SUBAGENT: ReadonlySet<string> = new Set<string>([...SUBAGENT_DONE_STATUSES, 'rolled_back', 'closed'])
const NO_QUESTION_TEXT = '(question text unavailable)'

const LINK_SOURCES: ReadonlyArray<PullRequestLink['source']> = ['manual', 'created', 'agent', 'stack', 'stack-dismissed']

const runStatusOf = (v: unknown): RunStatus | null => RUN_STATUSES.find((s) => s === v) ?? null
const linkSourceOf = (v: unknown): PullRequestLink['source'] | null => LINK_SOURCES.find((s) => s === v) ?? null

/**
 * docketship#5398: whether the owner opened the thread, or its read mark moved, after `since`, read now: T3 records an open without bumping `updated_at`, so a held snapshot may not show it.
 * True when it cannot tell: no such thread, an unreadable value, or a failed read.
 */
export function ownerSawSince(dbPath: string, threadId: string, since: number): boolean {
  try {
    const row = withT3Db(dbPath, (db) => queryThreadSeen(db, threadId))
    if (row === undefined || row === null) return true
    const { openedAt } = openedAtOf(row.opened_at)
    const old = (at: unknown): boolean => at === null || (typeof at === 'string' && Date.parse(at) <= since)
    return !(old(openedAt) && old(row.last_visited_at))
  } catch {
    return true
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

function parseJson(text: unknown): unknown {
  if (typeof text !== 'string') return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function errcodeOf(error: unknown): number | null {
  return isRecord(error) && typeof error.errcode === 'number' ? error.errcode : null
}

/** SQLITE_BUSY (5) and SQLITE_LOCKED (6), including their extended codes. */
function isLocked(error: unknown): boolean {
  const code = errcodeOf(error)
  if (code !== null && ((code & 0xff) === 5 || (code & 0xff) === 6)) return true
  return /database (table )?is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(errorMessage(error))
}

function problemOf(error: unknown): SourceProblem {
  if (isLocked(error)) return { kind: 't3-db-locked' }
  const message = errorMessage(error)
  if (/unable to open database/i.test(message)) return { kind: 't3-db-missing' }
  // A missing table or column, a file that is not a database, or any other read failure: the shape is not what this reader expects.
  return { kind: 't3-schema-changed' }
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function pullRequestsOf(payload: Record<string, unknown>): PullRequestLink[] {
  const links: PullRequestLink[] = []
  const entries = Array.isArray(payload.pullRequests) ? payload.pullRequests : []
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    const repo = str(entry.repository)
    const number = num(entry.number)
    const source = linkSourceOf(entry.source)
    if (repo === null || number === null || source === null) continue
    links.push({ repo, number, source })
  }
  // T3 derives `branchPullRequest` from the branch name; it is kept so core can see it and never bind on it.
  const branch = payload.branchPullRequest
  if (isRecord(branch)) {
    const repo = str(branch.repository)
    const number = num(branch.number)
    if (repo !== null && number !== null) links.push({ repo, number, source: 'branch' })
  }
  return links
}

function questionText(raw: unknown): string {
  return questionTextOf(parseJson(raw))
}

/** The question texts of a `user_input_request` item's `questions` array, one per line; the placeholder when there are none. */
function questionTextOf(parsed: unknown): string {
  if (!Array.isArray(parsed)) return NO_QUESTION_TEXT
  const texts = parsed.flatMap((q) => (isRecord(q) && typeof q.question === 'string' && q.question !== '' ? [q.question] : []))
  return texts.length > 0 ? texts.join('\n') : NO_QUESTION_TEXT
}

/** docketship#3625: the questions of a `user_input_request` item that offer 2 or more labelled options, at most 4. T3's AskUserQuestion carries them; a question without them stays text-only. */
function questionsOf(parsed: unknown): OpenQuestion[] {
  if (!Array.isArray(parsed)) return []
  const out: OpenQuestion[] = []
  for (const q of parsed) {
    if (!isRecord(q) || typeof q.question !== 'string' || q.question === '' || !Array.isArray(q.options)) continue
    const options = q.options.flatMap((o) => (isRecord(o) && typeof o.label === 'string' && o.label !== '' ? [{ label: o.label, description: typeof o.description === 'string' ? o.description : '' }] : []))
    if (options.length < 2) continue
    out.push({ question: q.question, header: typeof q.header === 'string' ? q.header : '', multiSelect: q.multiSelect === true, options: options.slice(0, 4) })
  }
  return out.slice(0, 4)
}

/** docketship#5398: `payload.opens.openedAt`, when the owner last opened the thread (`lastVisitedAt` is a read mark, no newer than the thread's last change). Null: never; no key: unreadable. */
function openedAtOf(value: unknown): Pick<RawThread, 'openedAt'> {
  if (value === null || value === undefined) return { openedAt: null }
  const at = new Date(typeof value === 'number' ? value : Number.NaN)
  return Number.isNaN(at.getTime()) ? {} : { openedAt: at.toISOString() }
}

const TYPED_SOURCES: ReadonlySet<unknown> = new Set(['web', 'mobile', 'desktop'])
const MACHINE_SOURCES: ReadonlySet<unknown> = new Set(['server', 'mcp', 'provider'])
/** The most later server-sent user messages a thread is reported with; past it the thread reads unknown. */
const SERVER_MESSAGES_MAX = 200

/**
 * docketship#5286: what a thread's user messages (oldest first) and answered or approved requests prove about the owner. `ownerTyped` true: a T3 client typed one, or a runtime request was answered or approved by anyone but the hub (docketship#315: `answeredRequestQuery` leaves out a request whose every answer carries the hub's note).
 * False: neither, and `serverUserMessages` lists the ids of the later messages the server sent as the user (a picker reply is one), for the hub to match against its own sends.
 * Neither key: unknown, as for a thread with no user message or one whose source or author is unreadable. T3's idle compactions are left out.
 */
function ownerInputOf(rows: ReadonlyArray<Record<string, unknown>>, answered: boolean): Pick<RawThread, 'ownerTyped' | 'serverUserMessages'> {
  const messages = rows.filter((row) => !String(row.message_id).startsWith('idle-compact:'))
  if (answered || messages.some((row) => TYPED_SOURCES.has(row.source))) return { ownerTyped: true }
  if (messages.length === 0 || !messages.every((row) => MACHINE_SOURCES.has(row.source))) return {}
  const later = messages.slice(1).filter((row) => row.source === 'server')
  if (later.some((row) => str(row.created_by) === null)) return {}
  const ids = later.filter((row) => row.created_by === 'user').map((row) => String(row.message_id))
  return ids.length > SERVER_MESSAGES_MAX ? {} : { ownerTyped: false, serverUserMessages: ids }
}

/** #896: the threads the last read held, and the `updated_at` a delta read starts from. */
interface Prior {
  threads: ReadonlyMap<string, RawThread>
  since: string
}

interface ReadResult {
  /** Newest `updated_at` first, then thread id, as the threads query orders them. */
  threads: RawThread[]
  /** The threads this read built or re-queried; the others are as the last read left them (apart from the open-request and open-tool fields, which every read refreshes). */
  reread: ReadonlySet<string>
  /** True when the whole window was read. */
  full: boolean
}

const isDk = (threadId: string): boolean => threadId.startsWith('dk.')

/** #896: a held thread whose runs or subagents can still move without its `updated_at` moving; a delta read queries it again. */
const stillMoving = (t: RawThread): boolean => t.runs.some((r) => !isSettledRun(r.status)) || t.subagents.some((a) => !SETTLED_SUBAGENT.has(a.status))

/**
 * Reads every thread by yielding the queries it needs and receiving their rows, so the same logic runs under a synchronous driver
 * (`createT3Source`).
 */
function* readAll(cutoff: string, prior: Prior | null, schema: { projectRoot?: boolean; opens?: boolean }, reduceText: boolean): Generator<T3Query, ReadResult, unknown[]> {
  const all = function* (query: T3Query): Generator<T3Query, Array<Record<string, unknown>>, unknown[]> {
    const rows = yield query
    return rows.filter(isRecord)
  }

  // #896: the set of `dk.` threads is checked first; a change reads the whole window, since a delta cannot see a thread that is gone.
  let delta = prior
  if (delta !== null) {
    const dkNow = new Set((yield* all(dkThreadsQuery())).flatMap((r) => str(r.thread_id) ?? []))
    const dkHeld = [...delta.threads.keys()].filter(isDk)
    if (dkNow.size !== dkHeld.length || dkHeld.some((id) => !dkNow.has(id))) delta = null
  }

  // The schema cannot change while the process runs, so the probe runs on the first read of a source only.
  schema.projectRoot ??= (yield* all(projectRootProbeQuery())).some((r) => r.ok === 1)
  const withProjectRoot = schema.projectRoot
  const threadRows = yield* all(recentThreadsQuery(delta !== null, delta === null || delta.since < cutoff ? cutoff : delta.since, withProjectRoot))
  // #991: separately discover old open top-level non-dk threads for the hand-settle pass;
  // the normal window and dk exception above still bound reads of the rest of the database.
  const oldRows = yield* all(oldOpenThreadsQuery(cutoff, withProjectRoot))
  const oldIds = new Set(oldRows.flatMap((row) => str(row.thread_id) ?? []))

  const hasRunId = (yield* all(projectionColumnsQuery('runs'))).some((col) => col.name === 'run_id')
  const hasItemRunId = (yield* all(projectionColumnsQuery('turn_items'))).some((col) => col.name === 'run_id')

  // docketship#5398: until one thread holds an open time, a missing one proves nothing, so none is reported.
  if (schema.opens !== true && threadRows.some((row) => isDk(str(row.thread_id) ?? ''))) schema.opens = (yield* all(recordsOpensQuery())).length > 0
  const fresh = new Map<string, RawThread>()
  const metadata = (t: RawThread): string => JSON.stringify([t.createdAt, t.updatedAt, t.settledAt, t.archivedAt, t.deletedAt, t.lastVisitedAt, t.pinnedAt, t.autoSettleDisabledAt, t.snoozedUntil, t.branch, t.worktreePath, t.parentThreadId, t.relationshipToParent, t.pullRequests])
  for (const row of [...threadRows, ...oldRows]) {
    const threadId = str(row.thread_id)
    if (threadId === null) continue
    const payload: Record<string, unknown> = {
      pullRequests: parseJson(row.pull_requests),
      branchPullRequest: parseJson(row.branch_pull_request),
    }
    const candidate: RawThread = {
      threadId,
      createdAt: str(row.created_at) ?? '',
      updatedAt: str(row.updated_at) ?? '',
      settledAt: str(row.settled_at),
      archivedAt: str(row.archived_at),
      deletedAt: str(row.deleted_at),
      lastVisitedAt: str(row.last_visited_at),
      pinnedAt: str(row.pinned_at),
      autoSettleDisabledAt: str(row.auto_settle_disabled_at),
      snoozedUntil: str(row.snoozed_until),
      ...(isDk(threadId) && schema.opens === true ? openedAtOf(row.opened_at) : {}),
      branch: str(row.branch),
      worktreePath: str(row.worktree_path),
      projectRoot: str(row.workspace_root),
      relationshipToParent: str(row.relationship),
      parentThreadId: str(row.parent_thread_id),
      pullRequests: pullRequestsOf(payload),
      runs: [],
      messages: [],
      goalLineSeen: false,
      openUserInput: null,
      subagents: [],
    }
    // Old candidates are checked on every pass, but their unchanged histories stay held on a delta.
    const held = delta?.threads.get(threadId)
    if (oldIds.has(threadId) && held !== undefined && metadata(held) === metadata(candidate)) continue
    fresh.set(threadId, candidate)
  }

  // #896: a delta read keeps held threads inside the window or the old candidate set, re-queries those still moving, and
  // clears every field the open-request and open-tool scans below set again.
  const reread = new Set(fresh.keys())
  const threads = new Map<string, RawThread>()
  if (delta !== null) {
    for (const held of delta.threads.values()) {
      if (fresh.has(held.threadId) || (!isDk(held.threadId) && held.updatedAt < cutoff && !oldIds.has(held.threadId))) continue
      if (stillMoving(held)) {
        reread.add(held.threadId)
        Object.assign(held, { runs: [], messages: [], goalLineSeen: false, subagents: [], openAsk: null })
        delete held.ownerTyped
        delete held.serverUserMessages
      }
      threads.set(held.threadId, held)
    }
  }
  for (const [threadId, thread] of fresh) threads.set(threadId, thread)
  for (const thread of threads.values()) {
    thread.openUserInput = null
    delete thread.openQuestions
    delete thread.cancelledUserInput
    delete thread.openTool
    delete thread.latestItemAt
  }

  // A database built before T3 projected a request's `payload_json` cannot say who answered, so every answer there reads as the owner's (docketship#315).
  const requestColumns = (yield* all(projectionColumnsQuery('runtime_requests'))).map((col) => col.name)
  const hasRequestPayload = requestColumns.includes('payload_json')

  for (const part of chunks([...reread], CHUNK)) {
    for (const row of yield* all(runsQuery(part, hasRunId, hasItemRunId))) {
      const thread = threads.get(str(row.thread_id) ?? '')
      const status = runStatusOf(row.status)
      const ordinal = num(row.ordinal)
      if (thread === undefined || status === null || ordinal === null) continue
      const run: RunFacts = { status, ordinal, requestedAt: str(row.requested_at) ?? '', runId: str(row.run_id), ...(str(row.run_error) === null ? {} : { error: str(row.run_error) }) }
      thread.runs.push(run)
    }

    for (const row of yield* all(recentMessagesQuery(part, MESSAGES_PER_THREAD, { blankUserText: reduceText }))) {
      const thread = threads.get(str(row.thread_id) ?? '')
      const id = str(row.message_id)
      if (thread === undefined || id === null) continue
      const message: RawThread['messages'][number] = {
        id,
        role: str(row.role) ?? '',
        createdAt: str(row.created_at) ?? '',
        text: str(row.text) ?? '',
        streaming: row.streaming === 1,
        createdBy: str(row.created_by),
      }
      thread.messages.push(message)
    }
    // docketship#2958: a thread's newest `docketship_ask` block, read from the full text of its assistant messages (oldest first) before the reduction below drops that text.
    for (const threadId of part) {
      const thread = threads.get(threadId)
      if (thread === undefined) continue
      const assistant = thread.messages.filter((m) => m.role === 'assistant').sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
      thread.openAsk = parseAsk(assistant.map((m) => m.text))
    }
    if (reduceText) for (const threadId of part) { const thread = threads.get(threadId); if (thread !== undefined) thread.messages = reduceMessageText(thread.messages) }

    // docketship#5286: only a `dk.` thread can be swept, so only theirs are read. The window above is too short to prove the owner never typed.
    const dk = part.filter(isDk)
    if (dk.length > 0) {
      const sent = new Map<string, Array<Record<string, unknown>>>()
      for (const row of yield* all(userMessageSourcesQuery(dk))) {
        const threadId = str(row.thread_id) ?? ''
        sent.set(threadId, [...(sent.get(threadId) ?? []), row])
      }
      const answered = new Set((yield* all(answeredRequestQuery(dk, hasRequestPayload ? HUB_ANSWER_MARKS : []))).map((row) => str(row.thread_id)))
      for (const threadId of dk) {
        const thread = threads.get(threadId)
        if (thread !== undefined) Object.assign(thread, ownerInputOf(sent.get(threadId) ?? [], answered.has(threadId)))
      }
    }

    // #667: the window above holds only the newest messages, and /goal follow-up turns push a run-1 GOAL message out of it.
    for (const row of yield* all(goalMessagesQuery(part))) {
      const thread = threads.get(str(row.thread_id) ?? '')
      if (thread !== undefined && GOAL_LINE.test(str(row.text) ?? '')) thread.goalLineSeen = true
    }

    for (const row of yield* all(subagentsQuery(part))) {
      const thread = threads.get(str(row.thread_id) ?? '')
      const status = str(row.status)
      if (thread === undefined || status === null) continue
      const subagent: SubagentFacts = { status, childThreadId: str(row.child_thread_id) }
      thread.subagents.push(subagent)
    }
  }

  const pending = yield* all(pendingUserInputQuery())
  for (const row of pending) {
    const thread = threads.get(str(row.thread_id) ?? '')
    const nodeId = str(row.node_id)
    if (thread === undefined || nodeId === null) continue
    const items = yield* all(questionItemQuery(nodeId))
    thread.openUserInput = questionText(items[0]?.questions)
    const openQuestions = questionsOf(parseJson(items[0]?.questions))
    if (openQuestions.length > 0) thread.openQuestions = openQuestions
  }

  // docketship#822: a thread whose newest user_input request was cancelled. Cancelled requests are few; the thread's newest request by created_at decides.
  // A database whose request table lacks the two time columns still yields a snapshot, without cancelled questions.
  const hasRequestTimes = requestColumns.includes('created_at') && requestColumns.includes('resolved_at')
  const cancelled = hasRequestTimes ? yield* all(cancelledUserInputQuery()) : []
  for (const row of cancelled) {
    const thread = threads.get(str(row.thread_id) ?? '')
    const askedAt = str(row.created_at)
    const cancelledAt = str(row.resolved_at)
    if (thread === undefined || askedAt === null || cancelledAt === null) continue
    thread.cancelledUserInput = { text: questionText(row.questions), askedAt, cancelledAt }
  }

  // The newest tool call still running.
  const tools = yield* all(openToolsQuery())
  for (const row of tools) {
    const thread = threads.get(str(row.thread_id) ?? '')
    const since = str(row.started_at)
    if (thread === undefined || since === null || row.type === 'subagent') continue
    thread.openTool = { name: row.type === 'command_execution' ? 'Bash' : (str(row.tool_name) ?? 'tool'), since }
  }

  // #639: a running thread with no assistant message yet shows its life in its timeline items. The newest item per thread, one query per chunk of those threads.
  const quiet = [...threads.values()].filter((t) => t.runs.some((r) => r.status === 'running') && !t.messages.some((m) => m.role === 'assistant'))
  for (const part of chunks(quiet.map((t) => t.threadId), CHUNK)) {
    for (const row of yield* all(latestItemQuery(part))) {
      const thread = threads.get(str(row.thread_id) ?? '')
      if (thread !== undefined) thread.latestItemAt = str(row.updated_at)
    }
  }

  const ordered = [...threads.values()].sort((a, b) => (a.updatedAt === b.updatedAt ? (a.threadId < b.threadId ? -1 : 1) : a.updatedAt < b.updatedAt ? 1 : -1))
  return { threads: ordered, reread: delta === null ? new Set(threads.keys()) : reread, full: delta === null }
}

/** What both sources share: the warn-once log, the failure snapshot, the zod pass over the raw threads and the health of the last snapshot. */
function createCore(options: T3SourceOptions) {
  const dbPath = options.dbPath ?? defaultT3DbPath()
  const warn = options.warn ?? ((message: string) => console.warn(message))
  const now = options.now ?? (() => new Date(ports().clock.now()))
  const logged = new Set<string>()
  const warnOnce = (message: string): void => {
    if (logged.has(message)) return
    logged.add(message)
    warn(message)
  }
  const pathExists = options.pathExists ?? existsSync
  let problems: string[] = []
  /** What the database's schema offers, probed once per source (#2232). */
  const schema: { projectRoot?: boolean; opens?: boolean } = {}
  // #896: the threads the last read held and when it read the whole window; null makes the next read a full one.
  let held: { threads: ReadonlyMap<string, RawThread>; maxUpdatedAt: string; fullAt: number } | null = null
  // #896: each held thread's parsed facts, with the open-request and open-tool fields they were parsed from.
  // docketship#4121: `read` is the hash of the whole thread they were parsed from.
  const parsed = new Map<string, { dynamic: string; read: string; facts: ThreadFacts }>()

  const fail = (problem: SourceProblem, detail: string): T3Snapshot => {
    held = null
    parsed.clear()
    warnOnce(`t3 source: ${problem.kind}: ${detail}`)
    return { threads: [], problem }
  }

  /** Keeps each thread that `ThreadFactsSchema` accepts and records the zod path of every field that failed in the others. */
  const parseThreads = (raw: readonly RawThread[], reread: ReadonlySet<string>): T3Snapshot['threads'] => {
    // One `git worktree list` per directory per pass: the lookup's cache lives only as long as this call.
    const worktreeHolder = options.worktreeHolder ?? worktreeHolderLookup(nodeGitRunner())
    const kept: T3Snapshot['threads'] = []
    raw.forEach((candidate, index) => {
      // #896: a thread this read did not re-query keeps its facts and version unless an open request or tool changed.
      const dynamic = JSON.stringify([candidate.openUserInput, candidate.openQuestions ?? null, candidate.cancelledUserInput ?? null, candidate.openTool ?? null, candidate.latestItemAt ?? null])
      const known = reread.has(candidate.threadId) ? undefined : parsed.get(candidate.threadId)
      if (known !== undefined && known.dynamic === dynamic) {
        kept.push(known.facts)
        return
      }
      // reqts/missing-worktree-threads.md: every T3 thread in this database is local, so a path absent on this disk is a missing worktree.
      if (candidate.worktreePath !== null && !pathExists(candidate.worktreePath)) {
        const repoDir = candidate.projectRoot ?? null
        candidate.missingWorktree = { path: candidate.worktreePath, checkedOutAt: candidate.branch === null ? null : worktreeHolder(candidate.worktreePath, candidate.branch, repoDir), ...(repoDir === null ? {} : { repoDir }) }
      }
      // docketship#4121: a thread queried again whose read is the same keeps its facts, so the reader keeps its mapped thread and the agent its digest. A second copy of
      // every thread was about 124 MB of what one full read of a replica holding about 5,800 threads allocated. The disk answers set just above are part of the hashed text.
      const read = hashOf(JSON.stringify(candidate))
      const same = parsed.get(candidate.threadId)
      if (same !== undefined && same.read === read) {
        same.dynamic = dynamic
        candidate.messages = same.facts.messages
        kept.push(same.facts)
        return
      }
      const data = decodeThreadFacts(candidate, (issues) => {
        parsed.delete(candidate.threadId)
        for (const issue of issues) {
          const path = ['threads', index, ...issue.path].join('.')
          if (!problems.includes(path)) problems.push(path)
          warnOnce(`t3 source: ${path}: ${issue.message}`)
        }
      })
      if (data === null) return
      const facts: ThreadFacts = { ...data, version: hashOf(JSON.stringify(data)) }
      parsed.set(candidate.threadId, { dynamic, read, facts })
      // #1944: the held read keeps the parsed message objects, so each message is held once.
      candidate.messages = facts.messages
      kept.push(facts)
    })
    const present = new Set(raw.map((t) => t.threadId))
    for (const id of parsed.keys()) if (!present.has(id)) parsed.delete(id)
    return kept
  }

  return {
    dbPath,
    health: (): T3Health => ({ problems: [...problems] }),
    /** Test hook (#1944): each distinct message object the held read and the parsed facts keep between cycles. A message held twice appears twice. */
    retainedMessages: (): Array<{ id: string }> => {
      const objects = new Set<object>()
      for (const thread of held?.threads.values() ?? []) for (const message of thread.messages) objects.add(message)
      for (const { facts } of parsed.values()) for (const message of facts.messages) objects.add(message)
      return [...objects] as Array<{ id: string }>
    },
    /** The window's cutoff, and what a delta read starts from; null prior is a full read (first read, after a failure, or 60 s after the last full one). */
    schema,
    begin: (): { cutoff: string; prior: Prior | null } => {
      problems = []
      const at = now().getTime()
      const cutoff = new Date(at - WINDOW_MS).toISOString()
      const since = held === null ? NaN : Date.parse(held.maxUpdatedAt) - OVERLAP_MS
      if (held === null || !Number.isFinite(since) || at - held.fullAt >= (options.fullReadEveryMs ?? FULL_READ_EVERY_MS) || at < held.fullAt) return { cutoff, prior: null }
      return { cutoff, prior: { threads: held.threads, since: new Date(since).toISOString() } }
    },
    /** Parses what `readAll` returned and keeps its threads for the next read. */
    finish: (result: ReadResult): T3Snapshot['threads'] => {
      const maxUpdatedAt = result.threads.reduce((max, t) => (t.updatedAt > max ? t.updatedAt : max), '')
      held = { threads: new Map(result.threads.map((t) => [t.threadId, t])), maxUpdatedAt, fullAt: result.full || held === null ? now().getTime() : held.fullAt }
      return parseThreads(result.threads, result.reread)
    },
    fail,
    failRead: (error: unknown): T3Snapshot => fail(problemOf(error), `${dbPath}: ${errorMessage(error)}`),
  }
}

export function createT3Source(options: T3SourceOptions = {}): T3Source & { retainedMessages(): Array<{ id: string }> } {
  const core = createCore(options)
  const open = options.open ?? ((path: string): T3Db => openT3Db(path))

  return {
    health: core.health,
    retainedMessages: core.retainedMessages,
    snapshot(whileOpen?: (db: T3Db, snapshot: T3Snapshot & { full?: boolean }) => void): T3Snapshot & { full?: boolean } {
      const { cutoff, prior } = core.begin()
      if (options.open === undefined && !existsSync(core.dbPath)) return core.fail({ kind: 't3-db-missing' }, `${core.dbPath} not found`)
      let db: T3Db | undefined
      try {
        db = open(core.dbPath)
        // #896: one read transaction pins one snapshot from the first SELECT, so a write between two of the queries below is not in it.
        db.prepare('BEGIN').all()
        const reading = readAll(cutoff, prior, core.schema, options.reduceMessageText === true)
        let step = reading.next()
        while (!step.done) {
          const { sql, params } = step.value
          step = reading.next(db.prepare(sql).all(...params))
        }
        const result = { threads: core.finish(step.value), problem: null, full: step.value.full }
        whileOpen?.(db, result)
        return result
      } catch (error) {
        return core.failRead(error)
      } finally {
        try {
          db?.prepare('COMMIT').all()
        } catch {
          // No open transaction (BEGIN never ran, or the failure ended it): closing the handle ends it either way.
        }
        try {
          db?.close()
        } catch {
          // A close failure after a read leaves nothing to recover.
        }
      }
    },
  }
}

