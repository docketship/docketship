// Row lifecycle (reqts/row-lifecycle.md §3.2, §3.4, §5.2): thread binding, ending classification, and the
// `work` state machine. Pure: no I/O, no clock (`now` is an argument), imports only ./model.js and the pure error-text readers.

import type {
  AutomationRecord,
  Budgets,
  Ending,
  CancelledUserInput,
  IssueFacts,
  LaunchKind,
  LaunchRecord,
  LaunchRef,
  LedgerSnapshot,
  MessageFacts,
  PrSnapshot,
  Report,
  RepoPolicy,
  RunFacts,
  SourceProblem,
  SubjectKey,
  ThreadFacts,
  Wait,
  Work,
} from './model.js'
import { configBlockOf, isConfigFault } from './config-block.js'
import { internalStepOf } from './internal-failure.js'
import { messageSteps, type MessageSteps } from './message-steps.js'
import { isSubagentDone, listedDeadlineMs, NO_STORIES_HEADING, OWNER_WAIT, OWNER_WAIT_LINE } from './model.js'
import { questionLimitViolation } from './question-limits.js'
import { claudeRecommendsLine, writtenRecommendation } from './recommendation-line.js'
import { quotaOf } from './quota-error.js'
import { isOutageError } from './outage-retry.js'
import { aliasSubject } from './repo-alias.js'
import { storyNumberOfBranch } from './story-branch.js'
import { ownerName } from './owner.js'

// --- time ---

function ms(iso: string): number {
  const v = Date.parse(iso)
  return Number.isNaN(v) ? 0 : v
}

const iso = (t: number): string => new Date(t).toISOString()

// --- base64url over UTF-8 (hand-written table; no Buffer) ---

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const B64_INDEX: ReadonlyMap<string, number> = new Map([...B64].map((c, i): [string, number] => [c, i]))

function encodeBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0
    const b1 = bytes[i + 1] ?? 0
    const b2 = bytes[i + 2] ?? 0
    const n = (b0 << 16) | (b1 << 8) | b2
    out += B64.charAt((n >> 18) & 63) + B64.charAt((n >> 12) & 63)
    if (i + 1 < bytes.length) out += B64.charAt((n >> 6) & 63)
    if (i + 2 < bytes.length) out += B64.charAt(n & 63)
  }
  return out
}

/** One decoder for every call: `decode` without `stream` keeps no state between calls. */
const UTF8 = new TextDecoder('utf-8', { fatal: true })

/** Null for a character outside the alphabet, a length no encoder produces, or bytes that are not UTF-8. */
function decodeBase64Url(text: string): string | null {
  if (text.length % 4 === 1) return null
  const bytes = new Uint8Array(Math.floor((text.length * 6) / 8))
  let n = 0
  let acc = 0
  let bits = 0
  for (const ch of text) {
    const v = B64_INDEX.get(ch)
    if (v === undefined) return null
    acc = (acc << 6) | v
    bits += 6
    if (bits >= 8) {
      bits -= 8
      bytes[n++] = (acc >> bits) & 255
      acc &= (1 << bits) - 1
    }
  }
  try {
    return UTF8.decode(bytes.subarray(0, n))
  } catch {
    return null
  }
}

// --- thread ids (§3.4 rule 1) ---

/** `dk.<base64url(subject)>.<uuid>`. */
export function threadIdFor(subject: SubjectKey, uuid: string): string {
  return `dk.${encodeBase64Url(subject)}.${uuid}`
}

// docketship#4855: `lesson` names a lesson's promote thread, so the hub settles it as it settles any thread whose subject has no row.
const SUBJECT_SHAPE = /^(story|epic|pr|env|attempt|lesson):./

/**
 * docketship#2787: each thread id's answer, so a caller that binds every thread on every pass (the hub) decodes each id once. An id's answer never changes.
 * The table empties when it reaches `SUBJECT_MEMO_MAX` ids, which keeps it to a few MB whatever ids pass through.
 */
const SUBJECT_MEMO_MAX = 20_000
const subjectMemo = new Map<string, SubjectKey | null>()

function decodeSubject(threadId: string): SubjectKey | null {
  const parts = threadId.split('.')
  if (parts.length !== 3 || parts[0] !== 'dk') return null
  const encoded = parts[1]
  const uuid = parts[2]
  if (!encoded || !uuid) return null
  const subject = decodeBase64Url(encoded)
  if (subject === null || !SUBJECT_SHAPE.test(subject)) return null
  return aliasSubject(subject)
}

/** The subject a `dk.` thread id names; null for any other id or a malformed `dk.` id. */
export function subjectOf(threadId: string): SubjectKey | null {
  const held = subjectMemo.get(threadId)
  if (held !== undefined) return held
  const subject = decodeSubject(threadId)
  if (subjectMemo.size >= SUBJECT_MEMO_MAX) subjectMemo.clear()
  subjectMemo.set(threadId, subject)
  return subject
}

// --- binding (§3.4) ---

/** Newest `createdAt` first, ties in input order. docketship#2873: each timestamp is parsed once, not twice per comparison. */
function newestFirst(threads: readonly ThreadFacts[]): ThreadFacts[] {
  const keyed = threads.map((thread) => ({ at: ms(thread.createdAt), thread }))
  keyed.sort((a, b) => b.at - a.at)
  return keyed.map((entry) => entry.thread)
}

/**
 * docketship#2787: the last few `bind` results with their inputs, newest first. The hub's runners bind the same thread objects several times a pass, each over its own copy of the list.
 * docketship#2935: an entry lives as long as its result does. The memo holds each result weakly, and a result holds its entry (inputs included) through `memoEntries`, so a pass's callers still hit while
 * one of them holds the map, and the threads of a finished pass are not kept alive by the memo (they were 2.4 MB of the live hub's heap, up to four passes of thread objects).
 */
const BIND_MEMO_SIZE = 4
interface BindMemoEntry { threads: readonly ThreadFacts[]; launches: readonly LedgerSnapshot['launches'][number][]; launchCount: number; adopted: LedgerSnapshot['adopted'] }
type BoundMap = ReadonlyMap<SubjectKey, readonly ThreadFacts[]>
const bindMemo: WeakRef<BoundMap>[] = []
const memoEntries = new WeakMap<BoundMap, BindMemoEntry>()

const sameThreads = (held: readonly ThreadFacts[], threads: readonly ThreadFacts[]): boolean => {
  if (held.length !== threads.length) return false
  for (let i = 0; i < held.length; i++) if (held[i] !== threads[i]) return false
  return true
}

/**
 * A thread binds to every subject a rule names: its `dk.` id, an adopted ledger binding, a story its cleanup launch covers (#838), or an
 * explicit `pullRequests` link (manual, created, agent, stack; never branch or stack-dismissed). Subagent threads never bind.
 * Rule 4 (a PR row taking its closed story's work) is the caller's job. Lists are newest first, each thread once.
 *
 * docketship#2787: a call with the same thread objects in the same order, the same `launches` array (and length) and the same `adopted` object as one of the last few calls returns that call's map.
 * The map and its lists are shared, so they are read-only.
 */
export function bind(threads: readonly ThreadFacts[], ledger: LedgerSnapshot): BoundMap {
  for (const ref of bindMemo) {
    const held = ref.deref()
    const m = held === undefined ? undefined : memoEntries.get(held)
    if (held !== undefined && m !== undefined && m.launches === ledger.launches && m.launchCount === ledger.launches.length && m.adopted === ledger.adopted && sameThreads(m.threads, threads)) return held
  }
  const out = bindAll(threads, ledger)
  memoEntries.set(out, { threads: [...threads], launches: ledger.launches, launchCount: ledger.launches.length, adopted: ledger.adopted })
  bindMemo.unshift(new WeakRef(out))
  bindMemo.length = Math.min(bindMemo.length, BIND_MEMO_SIZE)
  return out
}

/** docketship#2908: the stories each cleanup launch covers (#838), by the launch's thread id. */
export function launchCovers(ledger: LedgerSnapshot): ReadonlyMap<string, readonly SubjectKey[]> {
  return new Map(ledger.launches.flatMap((l) => (l.covers === undefined ? [] : [[l.threadId, l.covers] as const])))
}

/**
 * The subjects one thread binds to (the rule `bind` applies to each thread): its `dk.` id, an adopted ledger binding, a story its cleanup launch covers, or an explicit
 * `pullRequests` link. A subagent thread binds to none. docketship#2908: the hub's thread index calls this for the one thread a change touched.
 */
export function threadBinds(thread: ThreadFacts, adopted: LedgerSnapshot['adopted'], covers: Pick<ReadonlyMap<string, readonly SubjectKey[]>, 'get'>): SubjectKey[] {
  if (thread.relationshipToParent === 'subagent') return []
  const subjects = new Set<SubjectKey>()
  const fromId = subjectOf(thread.threadId)
  if (fromId !== null) subjects.add(fromId)
  const held = adopted[thread.threadId]
  if (held !== undefined) subjects.add(held)
  for (const covered of covers.get(thread.threadId) ?? []) subjects.add(covered)
  for (const link of thread.pullRequests) {
    if (link.source === 'branch' || link.source === 'stack-dismissed') continue
    subjects.add(`pr:${link.repo}#${link.number}`)
  }
  return [...subjects]
}

/** A timestamp as `bind` orders by it (an unparsable one reads 0). docketship#2908: the hub's thread index sorts one subject's few threads with it. */
export const createdAtMs = ms

function bindAll(threads: readonly ThreadFacts[], ledger: LedgerSnapshot): Map<SubjectKey, ThreadFacts[]> {
  const out = new Map<SubjectKey, ThreadFacts[]>()
  const covers = launchCovers(ledger)
  for (const thread of newestFirst(threads)) {
    for (const subject of threadBinds(thread, ledger.adopted, covers)) {
      const list = out.get(subject)
      if (list) list.push(thread)
      else out.set(subject, [thread])
    }
  }
  return out
}

/** The newest thread with no settledAt, archivedAt, or deletedAt. */
export function currentThread(threads: readonly ThreadFacts[]): ThreadFacts | null {
  return newestFirst(threads).find((t) => t.settledAt === null && t.archivedAt === null && t.deletedAt === null) ?? null
}

/** The newest (highest ordinal) run that is not queued; with every run queued, the oldest queued run. */
export function activeRun(thread: ThreadFacts): RunFacts | null {
  let newest: RunFacts | null = null
  let oldestQueued: RunFacts | null = null
  for (const run of thread.runs) {
    if (run.status === 'queued') {
      if (oldestQueued === null || run.ordinal < oldestQueued.ordinal) oldestQueued = run
    } else if (newest === null || run.ordinal > newest.ordinal) {
      newest = run
    }
  }
  return newest ?? oldestQueued
}

/** Subagents whose status is not completed, failed, cancelled, or interrupted. */
export function openSubagents(thread: ThreadFacts): ThreadFacts['subagents'] {
  return thread.subagents.filter((s) => !isSubagentDone(s.status))
}

function newestMessageAt(thread: ThreadFacts): number | null {
  let newest: number | null = null
  for (const m of thread.messages) {
    const at = ms(m.createdAt)
    if (newest === null || at > newest) newest = at
  }
  return newest
}

/**
 * The newest message on the thread, or while it has open subagents, the newest across the thread and the
 * child threads found in `byId`. Falls back to updatedAt, then createdAt.
 */
export function lastActivityAt(thread: ThreadFacts, byId: Pick<ReadonlyMap<string, ThreadFacts>, 'get'>): string {
  let newest = newestMessageAt(thread)
  for (const sub of openSubagents(thread)) {
    const child = sub.childThreadId === null ? undefined : byId.get(sub.childThreadId)
    if (!child) continue
    const at = newestMessageAt(child)
    if (at !== null && (newest === null || at > newest)) newest = at
  }
  if (newest !== null) return iso(newest)
  return thread.updatedAt || thread.createdAt
}

// --- ending (§3.2) ---

const WAIT_CHECKS = /^\s*WAITING ON CHECKS:\s*(.+)$/
const WAIT_REF = /^\s*WAITING ON (?:MERGE\s+)?((?:[\w.-]+\/[\w.-]+)?#\d+)(?:\s*:\s*(.*))?\s*$/
const WAIT_PERSON = /^\s*WAITING ON PERSON\s+@([\w-]+(?:\[bot\])?):\s*(.+)$/i
const WAIT_UNTIL = /^\s*WAITING ON UNTIL\s+(\d{4}-\d{2}-\d{2}(?:T[0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?)?):\s*(.+)$/
/** Also read by tests/helpers/model-table-run.ts (#1098), so the nightly probe and the bridge agree on the banner. */
export const SETTLE_NOW = /^\s*YOU CAN SETTLE THIS ISSUE NOW/im
const EXIT_DONE = /^\s*EXIT:\s*done\b/im
const PR_REF = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)|#(\d+)/

function firstPrRef(text: string): { repo: string; number: number; url: string } | null {
  const m = PR_REF.exec(text)
  if (!m) return null
  if (m[1] !== undefined && m[2] !== undefined) return { repo: m[1], number: Number(m[2]), url: m[0] }
  if (m[3] !== undefined) return { repo: '', number: Number(m[3]), url: '' }
  return null
}

/** The last line of the message that starts with `WAITING ON` after optional whitespace; '' when none does. */
export function lastWaitingLine(text: string): string {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? ''
    if (/^\s*WAITING ON/.test(line)) return line.trimEnd()
  }
  return ''
}

/** The typed wait on the last line that starts with `WAITING ON`; null for a line with no kind after WAITING ON, an unknown kind, or no WAITING line. */
/** docketship#2941: where `work()` finds an open PR by repo and number: a list it scans, or a lookup that answers without a scan (`prOf`, repo in any case). */
interface PrSource {
  prs?: readonly (Pick<PrSnapshot, 'repo' | 'number' | 'headRef'> & Partial<Pick<PrSnapshot, 'createdAt'>>)[]
  prOf?: (repo: string, number: number) => (Pick<PrSnapshot, 'repo' | 'number' | 'headRef'> & Partial<Pick<PrSnapshot, 'createdAt'>>) | undefined
}

function findPr(source: PrSource, repo: string, number: number): (Pick<PrSnapshot, 'repo' | 'number' | 'headRef'> & Partial<Pick<PrSnapshot, 'createdAt'>>) | undefined {
  if (source.prOf !== undefined) return source.prOf(repo, number)
  const lower = repo.toLowerCase()
  return source.prs?.find((p) => p.number === number && p.repo.toLowerCase() === lower)
}

// docketship#22: "403" next to a docketship or hub word, or a "write failed" phrase naming docketship: the thread says its brief or status write did not land.
const WRITE_FAILURE_RE = /\b(?:docketship|hub)\b[^\n]{0,120}\b(?:403|forbidden)\b|\b(?:403|forbidden)\b[^\n]{0,120}\b(?:docketship|hub)\b|\bdocketship\b[^\n]{0,60}\bwrites?\b[^\n]{0,40}\bfail/i

/** True when a message body reports that a docketship write failed (a 403 from the hub, say). */
function reportsWriteFailure(body: string): boolean {
  return WRITE_FAILURE_RE.test(body)
}

function parseWait(text: string, thread: ThreadFacts, input: PrSource & { repo?: string }): Extract<Ending, { kind: 'waiting-on' }> | null {
  const line = lastWaitingLine(text)
  if (/^\s*WAITING ON #children(?:\s*:\s*(.*))?\s*$/i.test(line)) return { kind: 'waiting-on', pr: null, text: '', wait: { kind: 'children' } }
  const checks = WAIT_CHECKS.exec(line)
  if (checks?.[1] !== undefined) {
    const what = checks[1].trim()
    const pr = firstPrRef(what)
    if (/^none\b/i.test(what) || /\b(?:another|the other) thread(?:'s|’s)?\b/i.test(what)) return null
    const repo = pr === null ? '' : (pr.repo || input.repo || '').toLowerCase()
    const snap = pr === null ? undefined : findPr(input, repo, pr.number)
    // #1039: a thread that linked the PR (link_pull_request) may run on a branch that no longer matches the PR head — a worktree `git checkout -b`, say — and still waits on it; the link, not the branch name, decides. A `branch` or `stack-dismissed` entry is T3's guess from the branch name, never a link.
    const linked = pr !== null && thread.pullRequests.some((l) => l.number === pr.number && l.repo.toLowerCase() === repo && l.source !== 'branch' && l.source !== 'stack-dismissed')
    if (snap !== undefined && thread.branch !== null && snap.headRef !== thread.branch && !linked) return null
    return { kind: 'waiting-on', pr, text: what, wait: { kind: 'checks', pr } }
  }
  const ref = line ? WAIT_REF.exec(line) : null
  if (ref?.[1] !== undefined) return { kind: 'waiting-on', pr: null, text: (ref[2] ?? '').trim(), wait: { kind: 'merge', ref: ref[1], trigger: 'close' } }
  const owned = OWNER_WAIT_LINE.exec(line)
  if (owned?.[1] !== undefined) {
    const question = owned[1].trim()
    // docketship#22: a message body above the line that reports a failed docketship write holds the only copy of the owner's commands; the limit nudge would send the thread to cut it, so no limit is set.
    const body = text.replace(line, '')
    const failed = reportsWriteFailure(body)
    const limit = failed ? null : questionLimitViolation(question)
    // docketship#55: the thread's own recommendation (a `Recommendation:` line, or a "Claude recommends" sentence in the body or the question). A message that reports a failed docketship write gets no nudge for it, as for the limit.
    const written = writtenRecommendation(body) ?? writtenRecommendation(question)
    const context = firstParagraph(body)
    return { kind: 'waiting-on', pr: null, text: question, wait: { kind: OWNER_WAIT }, ...(limit === null ? {} : { limit }), ...(written === null ? (failed ? {} : { unrecommended: true as const }) : { recommendation: written }), ...(claudeRecommendsLine(body) !== null || claudeRecommendsLine(question) !== null ? { claudeLine: true as const } : {}), ...(context === '' ? {} : { context }) }
  }
  const person = WAIT_PERSON.exec(line)
  if (person?.[1] !== undefined && person[2] !== undefined) return { kind: 'waiting-on', pr: null, text: person[2].trim(), wait: { kind: 'person', login: person[1] } }
  const until = WAIT_UNTIL.exec(line)
  if (until?.[1] !== undefined && until[2] !== undefined) return { kind: 'waiting-on', pr: null, text: until[2].trim(), wait: { kind: 'until', date: until[1] } }
  return null
}

/** docketship#24: the commands, paths and links of the message body, as the `steps` of a waiting-on ending; empty when it holds none. */
function stepsOf(text: string): { steps?: MessageSteps } {
  const steps = messageSteps(text)
  return steps === null ? {} : { steps }
}

/** docketship#233: the label of a recommendation line (`Recommendation:`, `Claude recommends:`), which the card shows in its own box and the context leaves out. */
const CONTEXT_REC_LINE = /^\s*(?:[-*]\s+)?\**(?:Claude\s+recommends|Recommendation):\**(.*)$/i

/** docketship#55, #233: every paragraph of a message body that is not a recommendation line, whitespace collapsed inside each and the paragraphs joined by a blank line, cut to 1500 characters; '' when the body holds none. Fenced blocks are left out (the steps carry them). A bare `Claude recommends:` label takes the text that follows it out too. */
function firstParagraph(body: string): string {
  let skipNext = false
  let fence: string | null = null
  const paragraphs: string[] = []
  const prose = body.split('\n').filter((line) => {
    if (fence !== null) { if (line.trim().startsWith(fence)) fence = null; return false }
    fence = /^\s*(`{3,}|~{3,})/.exec(line)?.[1] ?? null
    return fence === null
  })
  for (const block of prose.join('\n').split(/\n\s*\n/)) {
    const lines = block.split('\n')
    const kept: string[] = []
    let labelEndsBlock = false
    for (const [i, line] of lines.entries()) {
      const label = CONTEXT_REC_LINE.exec(line)
      if (label === null) { kept.push(line); continue }
      if (label[1]!.trim() !== '') continue
      if (i === lines.length - 1) labelEndsBlock = true
      else break
    }
    const text = kept.join(' ').replace(/\s+/g, ' ').trim()
    if (skipNext && lines.every((l) => !CONTEXT_REC_LINE.test(l))) { skipNext = false; continue }
    skipNext = labelEndsBlock
    if (text !== '') paragraphs.push(text)
  }
  const context = paragraphs.join('\n\n')
  return context.length > 1500 ? `${context.slice(0, 1499).trimEnd()}…` : context
}

function lastParagraph(text: string): string {
  const paragraphs = text.split(/\n\s*\n/).map((p) => p.trim()).filter((p) => p !== '')
  return paragraphs[paragraphs.length - 1] ?? ''
}

/** The newest assistant message by createdAt; streaming ones count only when `includeStreaming` is set. */
export function newestAssistantMessage<M extends Pick<MessageFacts, 'streaming' | 'createdAt'> & { role: string }>(thread: { messages: readonly M[] }, includeStreaming: boolean): M | null {
  let newest: M | null = null
  for (const m of thread.messages) {
    if (m.role !== 'assistant' || (m.streaming && !includeStreaming)) continue
    if (newest === null || ms(m.createdAt) > ms(newest.createdAt)) newest = m
  }
  return newest
}

/**
 * docketship#4321: a `settle-on-done` record covers the thread's assistant messages written at or before it. A done claim written after it (a `/goal` turn or a reply woke the settled thread,
 * and it ended again) is due its own settle; a thread with no assistant message is covered by any record, as before.
 */
export function settledClaim(records: readonly AutomationRecord[], threadId: string, thread: Pick<ThreadFacts, 'messages'> | undefined): boolean {
  const claimAt = thread === undefined ? null : newestAssistantMessage(thread, false)?.createdAt ?? null
  return records.some((r) => r.rule === 'settle-on-done' && r.threadId === threadId && (claimAt === null || ms(r.at) >= ms(claimAt)))
}

/** Newest message of any role. On a timestamp tie, keep the source's newest-first order. */
export function newestMessage(thread: ThreadFacts): MessageFacts | null {
  let newest: MessageFacts | null = null
  for (const message of thread.messages) {
    if (newest === null || ms(message.createdAt) > ms(newest.createdAt)) newest = message
  }
  return newest
}

/** True when the owner has not opened the thread since its newest assistant message (#550); a thread with no assistant message has nothing to see. */
function unseenSinceReply(thread: ThreadFacts): boolean {
  const newest = newestAssistantMessage(thread, true)
  if (newest === null) return false
  return thread.lastVisitedAt === null || ms(thread.lastVisitedAt) < ms(newest.createdAt)
}

/** docketship#822: the message Resume sends a thread whose question was cancelled. */
export function resumeMessage(question: string): string {
  return `T3 cancelled your last question before ${ownerName()} answered it:\n\n${question}\n\nAsk again or decide under the thread's tier rules, then continue the story.`
}

/** docketship#822: an assistant message after the question was asked, or a run requested after it was cancelled, means the thread went on without an answer. */
function resumedSince(thread: ThreadFacts, cancelled: CancelledUserInput): boolean {
  if (thread.messages.some((m) => m.role === 'assistant' && ms(m.createdAt) > ms(cancelled.askedAt))) return true
  return thread.runs.some((r) => ms(r.requestedAt) > ms(cancelled.cancelledAt))
}

/**
 * Reads the newest non-streaming assistant message. Rules, first match:
 * a cancelled `user_input` question nothing has followed (docketship#822); errored run status (a thread whose worktree is gone reads `worktree-missing` there and in (d), reqts/missing-worktree-threads.md); (a) a typed `WAITING ON <KIND>` line, the last one in the message wherever it sits (an untyped one is silent); (b) a `YOU CAN SETTLE THIS ISSUE NOW` line or `EXIT: done`;
 * (c) text ending in `?` or a pending user_input request; (c2) a parked question (#751: `input.parked`, the first `## Parked` bullet of a story that also carries `needs-decision`); (d) silent, or missing at the nudge cap.
 */
export function classifyEnding(thread: ThreadFacts, run: RunFacts | null, input: PrSource & { nudgeCapReached: boolean; parked?: string; repo?: string; report?: Report | null }): Ending {
  const gone = thread.missingWorktree
  const cancelled = thread.cancelledUserInput
  if (cancelled != null && !resumedSince(thread, cancelled)) return { kind: 'question-cancelled', text: cancelled.text }
  const worktreeMissing = (): Ending | null => (gone == null ? null : { kind: 'worktree-missing', path: gone.path, branch: thread.branch, checkedOutAt: gone.checkedOutAt, ...(gone.repoDir == null ? {} : { repoDir: gone.repoDir }) })
  if (run && (run.status === 'failed' || run.status === 'interrupted' || run.status === 'cancelled' || run.status === 'rolled_back')) {
    const quota = run.error == null ? null : quotaOf(run.error, new Date(run.requestedAt))
    // #1012: carry the reason only when the run recorded one, so a run with no error keeps the plain ending.
    const text = run.error?.trim()
    const error = text === undefined || text === '' ? {} : { error: text }
    // docketship#4067: an outage error carries when the run was requested, so the hub can retry once after the outage window.
    const outage = quota === null && text !== undefined && isOutageError(text) ? { outageAt: run.requestedAt } : {}
    return worktreeMissing() ?? (quota === null ? { kind: 'errored', status: run.status, ...outage, ...error } : { kind: 'errored', status: run.status, reason: 'quota', lane: quota.lane, resetAt: quota.resetAt, ...error })
  }
  const text = newestAssistantMessage(thread, false)?.text ?? ''
  // #1075: a typed `docketship_report({ state, waitsOn, ref })` classifies with no prose regex; the prose below is the one-release fallback.
  const report = input.report
  if (report != null) {
    if (report.state === 'settled') return { kind: 'claims-done', source: 'report' }
    const waitsOn = report.waitsOn?.trim() ?? ''
    const ref = report.ref?.trim() ?? ''
    const wait: Wait = waitsOn !== ''
      ? { kind: 'person', login: waitsOn }
      : ref !== ''
        ? { kind: 'merge', ref, trigger: 'close' }
        : { kind: OWNER_WAIT }
    return { kind: 'waiting-on', pr: null, text: (report.text ?? '').trim(), wait, ...stepsOf(text), source: 'report' }
  }
  // The one-release prose fallback, tagged so the bridge logs which path it used (#1075).
  const waiting = parseWait(text, thread, input)
  if (waiting !== null) return { ...waiting, ...stepsOf(text), source: 'prose' }
  if (SETTLE_NOW.test(text) || EXIT_DONE.test(text)) return { kind: 'claims-done', source: 'prose' }
  if (text.trim().endsWith('?') || thread.openUserInput !== null) {
    return { kind: 'question', text: lastParagraph(text) || thread.openUserInput || '' }
  }
  if (input.parked !== undefined) return { kind: 'question', text: input.parked, parked: true }
  return worktreeMissing() ?? (input.nudgeCapReached ? { kind: 'missing' } : { kind: 'silent' })
}

function parkedInput(issue: WorkInput['issue']): { parked?: string } {
  const parked = parkedDecision(issue)
  return parked === undefined ? {} : { parked }
}

/** #751: the first `## Parked` bullet when the story is parked for a decision (a bullet and the `needs-decision` label both hold), else undefined. */
export function parkedDecision(issue: Pick<IssueFacts, 'parked' | 'labels'> | null | undefined): string | undefined {
  if (issue == null || !issue.labels.includes('needs-decision')) return undefined
  return issue.parked.find((b) => b.trim() !== '')
}

/**
 * docketship#1958: which launch kinds build a story, so their settle block claims it done. `fix` (it settles after its push, #888), `answer` (it records the owner's
 * answers and marks the story ready), `define`, `repro`, `review`, `approve`, `verify`, `unblock`, `cleanup` and `promote` threads end their own work only.
 * A `Record` makes a new LaunchKind fail typecheck until it is classified.
 */
const CLAIMANT_KIND: Record<LaunchKind, boolean> = {
  start: true,
  answer: false,
  thread: true,
  // docketship#3266: a discussion thread investigates and answers; it never claims the story done.
  discuss: false,
  adopted: true,
  fix: false,
  review: false,
  define: false,
  repro: false,
  approve: false,
  verify: false,
  unblock: false,
  cleanup: false,
  // docketship#4855: a promote thread works a lesson, which is no story.
  promote: false,
}

/**
 * True when a thread launched as `kind` may claim story `storyNumber` done. A thread with no launch record claims it only on the story's own branch
 * (`story/<n>-…`, the shape `threadIdFor` and the start brief produce); a `cleanup/`, `answer/` or other branch never does (docketship#3248: a `cleanup/records`
 * thread bound to #3244 by its key said done and the hub closed #3244 with none of its work built).
 */
export function claimsStoryDone(kind: LaunchKind | undefined, thread: Pick<ThreadFacts, 'branch'>, storyNumber: number): boolean {
  if (kind !== undefined) return CLAIMANT_KIND[kind]
  return thread.branch !== null && storyNumberOfBranch(thread.branch) === storyNumber
}

/** docketship#4631: the thread's closing message says the story is blocked (`is still blocked`, `status blocked`, `issue-status ... blocked`). */
const SAYS_BLOCKED = /\b(?:is|are|stays?|remains?|reads?|still|status)\s+`?blocked\b|\bissue-status\b[^\n]*\bblocked\b/i
/** A `GOAL:` line quotes the goal condition, which names a `blocked` status whatever the thread ended on, so it is not read. */
const GOAL_LINE = /^\s*GOAL:.*$/gim

/**
 * docketship#4631: the closing message of a thread that links no PR says the story is blocked. Only `blocked-claims-audit` reads this: it lists closed stories, and a closed story
 * keeps no status comment to read. The hub's own rows read `wroteBlocked` (docketship#4653).
 */
export function endedBlockedByText(thread: Pick<ThreadFacts, 'pullRequests'> & { messages: ThreadFacts['messages'] }): boolean {
  if (thread.pullRequests.length > 0) return false
  return SAYS_BLOCKED.test((newestAssistantMessage(thread, false)?.text ?? '').replace(GOAL_LINE, ''))
}

/**
 * docketship#4653: the story's status comment reads `blocked` and was written at or after the thread started, so the thread ran `issue-status ... blocked`. A thread that ended
 * blocked still prints the settle banner, which then says the thread is done talking, not that the Done-when holds. A comment with no stamp (`markerBy`) cannot be dated to the
 * thread, so it counts for none.
 */
function wroteBlocked(thread: Pick<ThreadFacts, 'createdAt'>, issue: Pick<IssueFacts, 'marker' | 'markerBy'>): boolean {
  if (issue.marker?.status !== 'blocked' || issue.markerBy === undefined) return false
  return ms(issue.markerBy.at) >= ms(thread.createdAt)
}

/** #493: a settled thread whose newest finished assistant message carries the settle banner or `EXIT: done`. docketship#4653: a thread that wrote a blocked status claims nothing. */
export function settledClaimsDone(thread: ThreadFacts, issue: Pick<IssueFacts, 'marker' | 'markerBy'>): boolean {
  if (thread.settledAt === null) return false
  if (wroteBlocked(thread, issue)) return false
  return carriesDoneLine(newestAssistantMessage(thread, false)?.text ?? '')
}

/** The text carries the settle banner or `EXIT: done`, whatever the thread's other facts say. */
export function carriesDoneLine(text: string): boolean {
  return SETTLE_NOW.test(text) || EXIT_DONE.test(text)
}

/**
 * #1035: true when the nudge for the thread's newest assistant message was dropped after its sends failed (T3 down for the five attempts).
 * Automation counts a dropped record as spent for that message id and sends no second nudge, so the count never reaches the cap and the row
 * would read `silent` ("Ended, nudging") for good. A dropped nudge ends the nudging the same way the cap does.
 */
function nudgeDropped(thread: ThreadFacts, automation: readonly AutomationRecord[]): boolean {
  const newest = newestAssistantMessage(thread, false)
  if (newest === null) return false
  return automation.some((r) => r.rule === 'nudge' && r.threadId === thread.threadId && r.status === 'dropped' && r.key === newest.id)
}

/**
 * Nudges sent to the thread that still count toward the cap: those newer than the newest user message that
 * docketship did not author. Such a message resets the count.
 */
export function nudgeCount(thread: ThreadFacts, automation: readonly AutomationRecord[]): number {
  return nudgeCountOf(thread, automation.filter((r) => r.threadId === thread.threadId))
}

/** `nudgeCount` from one thread's own records (`own`), so a caller holding a per-thread index skips the whole-ledger scan. */
export function nudgeCountOf(thread: ThreadFacts, own: readonly AutomationRecord[]): number {
  const lastUser = lastOwnerMessageAt(thread, own)
  let count = 0
  for (const r of own) {
    if (r.rule !== 'nudge') continue
    if (lastUser === null || ms(r.at) > lastUser) count += 1
  }
  return count
}

/** The time of the newest user message docketship did not author, or null. The wire marks every bridge turn `createdBy: user`, so a turn is docketship's own when an automation record names its message id (§5.3). */
function lastOwnerMessageAt(thread: ThreadFacts, own: readonly AutomationRecord[]): number | null {
  const sent = new Set(own.flatMap((r) => (r.messageId != null ? [r.messageId] : [])))
  let lastUser: number | null = null
  for (const m of thread.messages) {
    if (m.role !== 'user' || m.createdBy === 'docketship' || sent.has(m.id)) continue
    const at = ms(m.createdAt)
    if (lastUser === null || at > lastUser) lastUser = at
  }
  return lastUser
}

/**
 * True when the owner wrote to the thread after an earlier nudge to it. A thread that ended waiting on the owner and was nudged once
 * has its question; another nudge after the owner's reply only makes it repeat the ask, because the cap resets at each owner message.
 */
export function ownerRepliedSinceNudge(thread: ThreadFacts, own: readonly AutomationRecord[]): boolean {
  const lastUser = lastOwnerMessageAt(thread, own)
  if (lastUser === null) return false
  return own.some((r) => r.rule === 'nudge' && ms(r.at) < lastUser)
}

/**
 * The newest nudge record written after the owner's last message in the thread, or undefined. The nudge cap resets at each owner message,
 * so a nudge from before the reply no longer bounds the next one (#4486).
 */
export function lastNudgeSinceOwnerReply(thread: ThreadFacts | undefined, own: readonly AutomationRecord[]): AutomationRecord | undefined {
  const lastUser = thread === undefined ? null : lastOwnerMessageAt(thread, own)
  return own.filter((r) => r.rule === 'nudge' && (lastUser === null || ms(r.at) >= lastUser)).sort((x, y) => ms(y.at) - ms(x.at))[0]
}

// --- work (§3.2) ---

export interface WorkInput {
  subject: SubjectKey
  /** Bound threads, newest first. */
  bound: readonly ThreadFacts[]
  allThreads: Pick<ReadonlyMap<string, ThreadFacts>, 'get' | 'has'>
  /** This subject's launch records. */
  launches: readonly LaunchRecord[]
  automation: readonly AutomationRecord[]
  budgets: Budgets
  policy: RepoPolicy
  t3Problem: SourceProblem | null
  /** #896: the remote environments whose read failed, by id; their threads are missing or stale, so an unlisted launch on one of them is not yet failed. */
  unreachableEnvironments?: ReadonlyMap<string, SourceProblem>
  /** #1311: the threads on a remote environment that this bridge did not launch. The runtime skips every nudge to them (that machine's bridge owns it), so a silent ending there is never nudged. */
  foreignThreads?: Pick<ReadonlySet<string>, 'has'>
  now: Date
  /** The story issue the subject is, when it is one; `classifyEnding` reads its `## Parked` bullets and labels (#751). */
  issue?: Pick<IssueFacts, 'parked' | 'labels'> & Partial<Pick<IssueFacts, 'kind' | 'epicChildren' | 'children' | 'report' | 'closingPrs'>> | null
  /** The open PRs. `createdAt` lets `work()` tell a failed launch older than a closing PR from a newer one (docketship#1933). */
  prs?: readonly (Pick<PrSnapshot, 'repo' | 'number' | 'headRef'> & Partial<Pick<PrSnapshot, 'createdAt'>>)[]
  /** docketship#2941: the same PRs by repo and number, for a caller that holds an index and would not build the list. Wins over `prs`. */
  prOf?: PrSource['prOf']
}

/**
 * docketship#1933: true when the story has an open closing PR created after `launch` failed. A thread docketship never bound opened that PR, so the failure is not the row's state;
 * the row reads the PR's state, and the bridge dismisses the launch (`pickSupersededLaunches`). The anchor is the PR's creation (`PrSnapshot.createdAt`), the failure's instant is `attemptedAt`.
 */
export function supersededByClosingPr(launch: Pick<LaunchRecord, 'attemptedAt'>, input: Pick<WorkInput, 'issue' | 'prs' | 'prOf'>): boolean {
  const closing = input.issue?.closingPrs ?? []
  if (closing.length === 0) return false
  return closing.some((ref) => {
    const found = input.prOf !== undefined ? input.prOf(ref.repo, ref.number) : input.prs?.find((pr) => pr.repo === ref.repo && pr.number === ref.number)
    const createdAt = found?.repo === ref.repo ? found.createdAt : undefined
    return createdAt !== undefined && ms(createdAt) > ms(launch.attemptedAt)
  })
}

/** True when `launch` failed, is not dismissed, is newer than every bound thread, and no open closing PR was created after it failed. */
function newerFailedLaunch(launch: LaunchRecord, input: WorkInput): boolean {
  return launch.errorCode !== null && launch.dismissedAt === null && input.bound.every((t) => ms(launch.createdAt) > ms(t.createdAt)) && !supersededByClosingPr(launch, input)
}

/** The subject's newest launch by `createdAt`, the one `work()` reads; null for none. */
export function newestLaunch(launches: readonly LaunchRecord[]): LaunchRecord | null {
  let newest: LaunchRecord | null = null
  for (const l of launches) if (newest === null || ms(l.createdAt) > ms(newest.createdAt)) newest = l
  return newest
}

function currentWork(thread: ThreadFacts, input: WorkInput): Work {
  const { allThreads, budgets, policy, now } = input
  const ref = { threadId: thread.threadId }
  const run = activeRun(thread)

  // 3.1
  if (thread.openUserInput !== null) return { kind: 'asking', thread: ref, question: thread.openUserInput, ...(thread.openQuestions === undefined ? {} : { questions: thread.openQuestions }) }

  // 3.2
  const hasAssistant = newestAssistantMessage(thread, true) !== null
  const beforeReply = run === null || run.status === 'preparing' || run.status === 'queued' || run.status === 'starting' || (run.status === 'running' && !hasAssistant)
  if (beforeReply) {
    // #639: a running run with no assistant message yet is alive while its timeline items keep arriving; the budget counts from the newest one.
    const itemAt = run?.status === 'running' && thread.latestItemAt ? thread.latestItemAt : null
    const since = itemAt !== null && ms(itemAt) > ms(thread.createdAt) ? itemAt : thread.createdAt
    // docketship#4319: facts from a failed environment read are frozen at that read, so their age is the outage's, not the thread's; no stall is read from them.
    if (thread.lastGoodAt === undefined && now.getTime() - ms(since) >= budgets.firstReplyMs) {
      return { kind: 'stalled', thread: ref, why: 'no-first-reply', since }
    }
    const record = input.launches.find((l) => l.threadId === thread.threadId)
    const launch: LaunchRef = { threadId: thread.threadId, kind: record?.kind ?? 'start' }
    return { kind: 'starting', launch, listed: true, since }
  }

  const quiet = (): Work | null => {
    const last = lastActivityAt(thread, allThreads)
    return thread.lastGoodAt === undefined && now.getTime() - ms(last) >= policy.stallLimitMs ? { kind: 'stalled', thread: ref, why: 'quiet', since: last } : null
  }

  // 3.3
  if (run.status === 'running') {
    return quiet() ?? { kind: 'working', thread: ref, lastActivityAt: lastActivityAt(thread, allThreads) }
  }

  const finished = run.status === 'completed' || run.status === 'waiting'

  // 3.4
  const open = openSubagents(thread)
  if (finished && open.length > 0) {
    return quiet() ?? { kind: 'delegating', thread: ref, children: open.length, lastActivityAt: lastActivityAt(thread, allThreads) }
  }

  // #1351: a thread on a failed environment read has no confirmed run status or message; reading its stale facts as an ending would put a wrong row up.
  if (thread.lastGoodAt !== undefined) return { kind: 'unknown', why: (thread.environmentId === undefined ? undefined : input.unreachableEnvironments?.get(thread.environmentId)) ?? { kind: 'network' } }

  // 3.5 and 3.6
  const nudgeCapReached = nudgeCount(thread, input.automation) >= budgets.nudgeCap || nudgeDropped(thread, input.automation) || input.foreignThreads?.has(thread.threadId) === true
  let ending = classifyEnding(thread, run, { nudgeCapReached, ...parkedInput(input.issue), report: input.issue?.report ?? null, repo: input.subject.slice(input.subject.indexOf(':') + 1, input.subject.lastIndexOf('#')), ...(input.prs === undefined ? {} : { prs: input.prs }), ...(input.prOf === undefined ? {} : { prOf: input.prOf }) })
  if (ending.kind === 'waiting-on' && ending.wait.kind === 'children') {
    const issue = input.issue
    // docketship#1941: a missing ## Stories heading does not stop the pick, and (#4615) it does not end the wait either: a real child problem still does.
    const problems = (issue?.epicChildren?.problems ?? []).filter((problem) => problem !== NO_STORIES_HEADING)
    const problem = issue?.kind !== 'epic' ? 'only an epic can wait on children' : problems[0] ?? (issue.epicChildren === undefined ? 'sub-issues not read' : issue.children?.length ? null : 'no children filed')
    if (problem !== null) ending = { kind: 'question', text: problem }
  }
  // docketship#58: a wait carries the time of the thread's last word (the same rule as `endedWork` in packages/core/src/thread-rows.ts), so the card can tell a wait that predates a hub fix.
  const endedAt = ending.kind === 'waiting-on' ? (newestAssistantMessage(thread, false)?.createdAt ?? (thread.updatedAt || thread.createdAt)) : null
  return {
    kind: 'ended',
    thread: ref,
    ending,
    draining: run.status === 'waiting',
    ...(endedAt === null ? {} : { endedAt }),
    ...(unseenSinceReply(thread) ? { unseen: true as const } : {}),
    ...(thread.pendingBackgroundTasks !== undefined && thread.pendingBackgroundTasks > 0 ? { backgroundTasks: true as const } : {}),
  }
}

/** The §3.2 rules in order; the first match wins. */
export function work(input: WorkInput): Work {
  // 1
  if (input.t3Problem !== null) return { kind: 'unknown', why: input.t3Problem }

  const launch = newestLaunch(input.launches)

  // 2
  if (launch && launch.errorCode === null && launch.dismissedAt === null && !input.allThreads.has(launch.threadId)) {
    const ref: LaunchRef = { threadId: launch.threadId, kind: launch.kind }
    const deadline = listedDeadlineMs(launch, input.budgets)
    const envProblem = launch.environmentId === undefined ? undefined : input.unreachableEnvironments?.get(launch.environmentId)
    if (input.now.getTime() >= deadline && envProblem !== undefined) return { kind: 'unknown', why: envProblem }
    if (input.now.getTime() >= deadline) return { kind: 'failed', launch: ref, why: 'not-listed', at: iso(deadline) }
    return { kind: 'starting', launch: ref, listed: false, step: launch.step, since: launch.attemptedAt }
  }

  // 3
  const current = currentThread(input.bound)
  if (current) {
    const currently = currentWork(current, input)
    // #1705: a Start new from an ended thread (#839, #1657) leaves that thread unsettled until the new thread lists. A launch failure that lands in between is the row's newer fact, so it
    // outranks that stuck ending, unless T3 lists the launch's own thread (a cleanup or Fix thread that ended while its launch recorded a late error). A config fault stays on the ended thread, which the retry sweep tries again (#1686).
    const stuckEnding = currently.kind === 'ended' && (currently.ending.kind === 'errored' ? currently.ending.reason !== 'quota' : currently.ending.kind === 'missing')
    const supersedes = stuckEnding && launch !== null && launch.errorCode !== null && !isConfigFault(launch.errorCode) && !input.allThreads.has(launch.threadId) && newerFailedLaunch(launch, input)
    if (!supersedes) return currently
  }

  // 4
  if (launch && launch.errorCode !== null && newerFailedLaunch(launch, input)) {
    const ref: LaunchRef = { threadId: launch.threadId, kind: launch.kind }
    // #1045: a rejection that names a disabled provider instance carries the instance and project, so every row it blocks reads one shared reason.
    if (launch.errorCode === 'config-blocked') {
      const blocked = configBlockOf(launch.errorText)
      return { kind: 'failed', launch: ref, why: 'config-blocked', at: launch.attemptedAt, ...(blocked === null ? {} : { blocked }) }
    }
    // #1931: an unexpected exception names the step that threw it, so the row reads which step to look at.
    if (launch.errorCode === 'internal') {
      const step = internalStepOf(launch.errorText)
      return { kind: 'failed', launch: ref, why: 'internal', at: launch.attemptedAt, ...(step === null ? {} : { step }) }
    }
    return { kind: 'failed', launch: ref, why: launch.errorCode, at: launch.attemptedAt }
  }

  // 5
  const last = newestFirst(input.bound)[0]
  return last ? { kind: 'none', last: { threadId: last.threadId } } : { kind: 'none' }
}
