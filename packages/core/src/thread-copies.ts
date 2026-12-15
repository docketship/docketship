// Private copies of the src/core helpers the thread machine reads (docketship#2053). packages/core imports no value from src/, so each helper is copied here and
// tests/unit/thread-table/thread-private-copies.test.ts pins every copy to its original. Pure: no I/O, no clock read.
import type { AutomationRecord, Budgets, CancelledUserInput, Ending, IssueFacts, LaunchRecord, MessageFacts, PrSnapshot, RunFacts, ThreadFacts } from '../../../src/core/model.ts'
import type { MessageSteps } from '../../../src/core/message-steps.ts'

// --- src/core/model.ts ---

/** src/core/model.ts NO_STORIES_HEADING (docketship#1941): the epicChildren.problems entry for an epic body with no ## Stories heading. */
export const NO_STORIES_HEADING = 'no ## Stories heading'

export const ms = (iso: string): number => {
  const v = Date.parse(iso)
  return Number.isNaN(v) ? 0 : v
}

export const iso = (t: number): string => new Date(t).toISOString()

/** src/core/model.ts SUBAGENT_DONE_STATUSES. */
const SUBAGENT_DONE = new Set(['completed', 'failed', 'cancelled', 'interrupted'])
export const isSubagentDone = (status: string): boolean => SUBAGENT_DONE.has(status)

export function listedDeadlineMs(record: Pick<LaunchRecord, 'attemptedAt' | 'sentAt'>, budgets: Pick<Budgets, 'listedMs' | 'unsentMs'>): number {
  return record.sentAt === null ? Date.parse(record.attemptedAt) + budgets.unsentMs : Date.parse(record.sentAt) + budgets.listedMs
}

// --- src/core/config-block.ts and internal-failure.ts ---

const DISABLED_INSTANCE = /Provider instance "([^"]+)" is disabled for project (\S+)/

export function configBlockOf(text: string | null | undefined): { instance: string; project: string } | null {
  const match = DISABLED_INSTANCE.exec(text ?? '')
  const instance = match?.[1]
  const project = match?.[2]
  return instance === undefined || project === undefined ? null : { instance, project }
}

const CONFIG_FAULT_CODES: ReadonlySet<string> = new Set(['t3-rejected', 't3-unreachable', 'no-project', 'config-blocked'])
export const isConfigFault = (code: string | null | undefined): boolean => code !== null && code !== undefined && CONFIG_FAULT_CODES.has(code)

const STEP_PREFIX = /^step ([a-z0-9-]+): /
export function internalStepOf(text: string | null | undefined): string | null {
  return STEP_PREFIX.exec(text ?? '')?.[1] ?? null
}

// --- src/core/quota-error.ts ---

const OPENROUTER_CREDIT = /requires more credits|would exceed your available credits|key limit exceeded|usage limit reached/i
const CLAUDE_LIMIT = /hit your (?:weekly|5-hour|usage|session) limit|claude (?:api )?(?:usage limit|rate limit reached)|weekly limit reached/i
const RESET_ISO = /resets\s+(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/i
const RESET_CLOCK = /resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i

function nextClock(after: Date, hour: number, minute: number): Date {
  const next = new Date(after)
  next.setHours(hour, minute, 0, 0)
  if (next.getTime() <= after.getTime()) next.setDate(next.getDate() + 1)
  return next
}

export function quotaOf(message: string, now: Date): { lane: 'claude' | 'openrouter'; resetAt: string | null } | null {
  const resetIso = RESET_ISO.exec(message)
  if (OPENROUTER_CREDIT.test(message)) return { lane: 'openrouter', resetAt: resetIso?.[1] ?? null }
  if (!CLAUDE_LIMIT.test(message)) return null
  const clock = RESET_CLOCK.exec(message)
  if (clock?.[1] === undefined || clock[3] === undefined) return { lane: 'claude', resetAt: resetIso?.[1] ?? null }
  if (Number.isNaN(now.getTime())) return { lane: 'claude', resetAt: resetIso?.[1] ?? null }
  const hour = (Number(clock[1]) % 12) + (clock[3].toLowerCase() === 'pm' ? 12 : 0)
  return { lane: 'claude', resetAt: nextClock(now, hour, Number(clock[2] ?? 0)).toISOString() }
}

// --- src/core/work.ts: thread reads ---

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

export const openSubagents = (thread: ThreadFacts): ThreadFacts['subagents'] => thread.subagents.filter((s) => !isSubagentDone(s.status))

/** Newest `createdAt` first, ties in input order. docketship#2873: each timestamp is parsed once, as in `src/core/work.ts`. */
export const newestFirst = (threads: readonly ThreadFacts[]): ThreadFacts[] =>
  threads.map((thread) => ({ at: ms(thread.createdAt), thread })).sort((a, b) => b.at - a.at).map((entry) => entry.thread)

export const currentThread = (threads: readonly ThreadFacts[]): ThreadFacts | null =>
  newestFirst(threads).find((t) => t.settledAt === null && t.archivedAt === null && t.deletedAt === null) ?? null

function newestMessageAt(thread: ThreadFacts): number | null {
  let newest: number | null = null
  for (const m of thread.messages) {
    const at = ms(m.createdAt)
    if (newest === null || at > newest) newest = at
  }
  return newest
}

export function lastActivityAt(thread: ThreadFacts, byId: ReadonlyMap<string, ThreadFacts>): string {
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

export function newestAssistantMessage(thread: ThreadFacts, includeStreaming: boolean): MessageFacts | null {
  let newest: MessageFacts | null = null
  for (const m of thread.messages) {
    if (m.role !== 'assistant' || (m.streaming && !includeStreaming)) continue
    if (newest === null || ms(m.createdAt) > ms(newest.createdAt)) newest = m
  }
  return newest
}

export function unseenSinceReply(thread: ThreadFacts): boolean {
  const newest = newestAssistantMessage(thread, true)
  if (newest === null) return false
  return thread.lastVisitedAt === null || ms(thread.lastVisitedAt) < ms(newest.createdAt)
}

export function resumedSince(thread: ThreadFacts, cancelled: CancelledUserInput): boolean {
  if (thread.messages.some((m) => m.role === 'assistant' && ms(m.createdAt) > ms(cancelled.askedAt))) return true
  return thread.runs.some((r) => ms(r.requestedAt) > ms(cancelled.cancelledAt))
}

export function nudgeCountOf(thread: ThreadFacts, own: readonly AutomationRecord[]): number {
  const sent = new Set(own.flatMap((r) => (r.messageId != null ? [r.messageId] : [])))
  let lastUser: number | null = null
  for (const m of thread.messages) {
    if (m.role !== 'user' || m.createdBy === 'docketship' || sent.has(m.id)) continue
    const at = ms(m.createdAt)
    if (lastUser === null || at > lastUser) lastUser = at
  }
  let count = 0
  for (const r of own) {
    if (r.rule !== 'nudge') continue
    if (lastUser === null || ms(r.at) > lastUser) count += 1
  }
  return count
}

export const nudgeCount = (thread: ThreadFacts, automation: readonly AutomationRecord[]): number => nudgeCountOf(thread, automation.filter((r) => r.threadId === thread.threadId))

export function nudgeDropped(thread: ThreadFacts, automation: readonly AutomationRecord[]): boolean {
  const newest = newestAssistantMessage(thread, false)
  if (newest === null) return false
  return automation.some((r) => r.rule === 'nudge' && r.threadId === thread.threadId && r.status === 'dropped' && r.key === newest.id)
}

export function parkedDecision(issue: Pick<IssueFacts, 'parked' | 'labels'> | null | undefined): string | undefined {
  if (issue == null || !issue.labels.includes('needs-decision')) return undefined
  return issue.parked.find((b) => b.trim() !== '')
}

export const newestLaunch = (launches: readonly LaunchRecord[]): LaunchRecord | null => {
  let newest: LaunchRecord | null = null
  for (const l of launches) if (newest === null || ms(l.createdAt) > ms(newest.createdAt)) newest = l
  return newest
}

// --- src/core/work.ts: ending text parsers ---

export const WAIT_CHECKS = /^\s*WAITING ON CHECKS:\s*(.+)$/
export const WAIT_REF = /^\s*WAITING ON (?:MERGE\s+)?((?:[\w.-]+\/[\w.-]+)?#\d+)(?:\s*:\s*(.*))?\s*$/
export const WAIT_JAMES = /^\s*WAITING ON (?:OWNER|JAMES):\s*(.+)$/
export const WAIT_PERSON = /^\s*WAITING ON PERSON\s+@([\w-]+(?:\[bot\])?):\s*(.+)$/i
export const WAIT_UNTIL = /^\s*WAITING ON UNTIL\s+(\d{4}-\d{2}-\d{2}(?:T[0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?)?):\s*(.+)$/
export const SETTLE_NOW = /^\s*YOU CAN SETTLE THIS ISSUE NOW/im
export const EXIT_DONE = /^\s*EXIT:\s*done\b/im
export const PR_REF = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)|#(\d+)/

export function firstPrRef(text: string): { repo: string; number: number; url: string } | null {
  const m = PR_REF.exec(text)
  if (!m) return null
  if (m[1] !== undefined && m[2] !== undefined) return { repo: m[1], number: Number(m[2]), url: m[0] }
  if (m[3] !== undefined) return { repo: '', number: Number(m[3]), url: '' }
  return null
}

export function lastWaitingLine(text: string): string {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? ''
    if (/^\s*WAITING ON/.test(line)) return line.trimEnd()
  }
  return ''
}

export function lastParagraph(text: string): string {
  const paragraphs = text.split(/\n\s*\n/).map((p) => p.trim()).filter((p) => p !== '')
  return paragraphs[paragraphs.length - 1] ?? ''
}

export type WaitingOn = Extract<Ending, { kind: 'waiting-on' }>

// docketship#55, #210: src/core/recommendation-line.ts writtenRecommendation, src/core/work.ts firstParagraph and reportsWriteFailure.
const REC_LINE = /^\s*(?:[-*]\s+)?\**(?:Recommendation|Claude(?:'|’)s default):\**\s*(.+?)\s*$/im
const REC_SENTENCE = /(?<=(?:^|[.?!][ \t]+)[ \t]*(?:[-*][ \t]+)?[*_]*)\b(?:Claude recommends|Claude(?:'|’)s default:)\b[^.?!\n]*[.?!]?/im
const CLAUDE_REC_LINE = /^Claude recommends:[ \t]*(.*?)[ \t]*$/i
const REC_SECTION_LABEL = /^(?:#+\s|[^\n]*:$)/
const WRITE_FAILURE = /\b(?:docketship|hub)\b[^\n]{0,120}\b(?:403|forbidden)\b|\b(?:403|forbidden)\b[^\n]{0,120}\b(?:docketship|hub)\b|\bdocketship\b[^\n]{0,60}\bwrites?\b[^\n]{0,40}\bfail/i
const reportsWriteFailure = (body: string): boolean => WRITE_FAILURE.test(body)

// docketship#224: a private copy of src/core/prose-normalize.ts `unwrapMarkerLine`, so a marker wrapped in markdown reads the same here as in src/core/recommendation-line.ts.
const REC_MARKER = /^(?:#{1,6}\s+Parked\b|WAITING ON\b|Options?\s*:|Claude(?:'|’)s (?:default|recommendation|pick)\s*:|Claude recommends\b|Recommend(?:ation|ed)\s*:|Default\s*:|[A-Za-z]+-only\s*:)/i
const REC_WHOLE_LINE: readonly RegExp[] = [/^`([^`]+)`$/, /^\*\*([^*]+)\*\*$/, /^__([^_]+)__$/, /^\*([^*\s][^*]*)\*$/, /^_([^_\s][^_]*)_$/]
function unwrapRecWhole(text: string): string {
  for (const re of REC_WHOLE_LINE) {
    const m = re.exec(text)
    if (m !== null) return m[1]!
  }
  return text
}
function unwrapRecLabel(text: string): string {
  const m = /^(?:`([^`]{1,48})`|\*\*([^*]{1,48})\*\*|__([^_]{1,48})__)(\s*:)?(\s|$)/.exec(text)
  if (m === null) return text
  const inner = (m[1] ?? m[2] ?? m[3])!.trim()
  const colon = m[4] === undefined ? '' : ':'
  if (!inner.endsWith(':') && colon === '') return text
  return `${inner.replace(/:$/, '')}:${m[5] === '' ? '' : ' '}${text.slice(m[0].length)}`.trimEnd()
}
function unwrapRecLine(line: string): string {
  if (/^\s*(?:`{3,}|~{3,})/.test(line)) return line
  let t = line.trim().replace(/^(?:>\s*)+/, '').replace(/\\([^\w\s])/g, '$1').replace(/^\\(?=[A-Za-z])/, '')
  for (let i = 0; i < 3; i++) {
    const next = unwrapRecWhole(t).trim()
    if (next === t) break
    t = next
  }
  t = unwrapRecLabel(t)
  const bare = t.replace(/^[-*]\s+/, '')
  return bare !== t && REC_MARKER.test(unwrapRecLabel(bare)) ? unwrapRecLabel(bare) : t
}

function claudeRecommendsLine(text: string): string | null {
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const m = CLAUDE_REC_LINE.exec(unwrapRecLine(lines[i]!))
    if (m === null) continue
    if (m[1] !== '') return m[1]!
    const paragraph: string[] = []
    for (const line of lines.slice(i + 1)) {
      const t = line.trim().replace(/^(?:>\s*)+/, '')
      if (t === '') {
        if (paragraph.length > 0) break
        continue
      }
      if (REC_SECTION_LABEL.test(t)) {
        if (paragraph.length === 0) return null
        break
      }
      paragraph.push(t)
    }
    return paragraph.length === 0 ? null : paragraph.join(' ')
  }
  return null
}

function writtenRecommendation(body: string): string | null {
  const claude = claudeRecommendsLine(body)
  if (claude !== null) return claude
  const line = REC_LINE.exec(body.split('\n').map(unwrapRecLine).join('\n'))?.[1]?.trim()
  if (line !== undefined && line !== '') return line
  const sentence = REC_SENTENCE.exec(body)?.[0]?.trim()
  return sentence === undefined || sentence === '' ? null : sentence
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

/** The typed wait on the last line that starts with `WAITING ON`; null for a line with no kind, an unknown kind, or no WAITING line. */
export function parseWait(text: string, thread: ThreadFacts, input: { repo?: string; prs?: readonly Pick<PrSnapshot, 'repo' | 'number' | 'headRef'>[] }): WaitingOn | null {
  const line = lastWaitingLine(text)
  if (/^\s*WAITING ON #children(?:\s*:\s*(.*))?\s*$/i.test(line)) return { kind: 'waiting-on', pr: null, text: '', wait: { kind: 'children' } }
  const checks = WAIT_CHECKS.exec(line)
  if (checks?.[1] !== undefined) {
    const what = checks[1].trim()
    const pr = firstPrRef(what)
    if (/^none\b/i.test(what) || /\b(?:another|the other) thread(?:'s|’s)?\b/i.test(what)) return null
    const repo = pr === null ? '' : (pr.repo || input.repo || '').toLowerCase()
    const snap = pr === null ? undefined : input.prs?.find((p) => p.number === pr.number && p.repo.toLowerCase() === repo)
    // #1039: a thread that linked the PR may run on a branch that no longer matches the PR head and still waits on it; the link, not the branch name, decides.
    const linked = pr !== null && thread.pullRequests.some((l) => l.number === pr.number && l.repo.toLowerCase() === repo && l.source !== 'branch' && l.source !== 'stack-dismissed')
    if (snap !== undefined && thread.branch !== null && snap.headRef !== thread.branch && !linked) return null
    return { kind: 'waiting-on', pr, text: what, wait: { kind: 'checks', pr } }
  }
  const ref = line ? WAIT_REF.exec(line) : null
  if (ref?.[1] !== undefined) return { kind: 'waiting-on', pr: null, text: (ref[2] ?? '').trim(), wait: { kind: 'merge', ref: ref[1], trigger: 'close' } }
  const james = WAIT_JAMES.exec(line)
  if (james?.[1] !== undefined) {
    const question = james[1].trim()
    const body = text.replace(line, '')
    const written = writtenRecommendation(body) ?? writtenRecommendation(question)
    const context = firstParagraph(body)
    return { kind: 'waiting-on', pr: null, text: question, wait: { kind: 'james' }, ...(written === null ? (reportsWriteFailure(body) ? {} : { unrecommended: true as const }) : { recommendation: written }), ...(claudeRecommendsLine(body) !== null || claudeRecommendsLine(question) !== null ? { claudeLine: true as const } : {}), ...(context === '' ? {} : { context }) }
  }
  const person = WAIT_PERSON.exec(line)
  if (person?.[1] !== undefined && person[2] !== undefined) return { kind: 'waiting-on', pr: null, text: person[2].trim(), wait: { kind: 'person', login: person[1] } }
  const until = WAIT_UNTIL.exec(line)
  if (until?.[1] !== undefined && until[2] !== undefined) return { kind: 'waiting-on', pr: null, text: until[2].trim(), wait: { kind: 'until', date: until[1] } }
  return null
}

// --- src/core/message-steps.ts (docketship#24) ---

const STEP_FENCE = /^\s*(`{3,}|~{3,})\s*([\w-]*)\s*$/
const STEP_SHELL_LANGS = new Set(['sh', 'bash', 'zsh', 'shell', 'console', 'terminal', 'sql', 'psql'])
const STEP_LINK = /https?:\/\/[^\s`<>()[\]]*[^\s`<>()[\].,;:!?]/g
// A path starts at a `/` that follows no word character, colon, dot or slash, so `and/or` and the path of a URL never match.
const STEP_PATH = /(?<![\w:/.~@+-])(\/(?:[\w.@+-]+\/)*[\w.@+-]+)/g

// docketship#235: private copy of src/core/message-steps.ts EPHEMERAL_PATH.
const EPHEMERAL_PATH = /^\/(?:private\/)?tmp(?:\/|$)|\/scratchpad\//
const uniqueSteps = (items: readonly string[]): string[] => [...new Set(items)]

// docketship#233: a repo-relative file path is a directory, a `/` and a file name with an extension: `docs/tutorial.md`, `packages/hub/src/app.ts`.
const STEP_REL_PATH = /^[A-Za-z0-9_.+-][\w.@+-]*(?:\/[\w.@+-]+)+\.[A-Za-z0-9]+$/
const STEP_REL_CODE_SPAN = /`([^`\n]+)`/g
const STEP_REL_MD_LINK = /\[[^\]]*\]\(([^()\s]+)\)/g

/** The repo-relative file path a code span or link target names, or null: no leading `./`, `#fragment`, `:line:col` or trailing dots; never `/`, `~`, a URL or a `..` segment. */
function stepRepoRelativePath(raw: string): string | null {
  const path = raw.trim().replace(/^\.\//, '').replace(/#.*$/, '').replace(/:\d+(?::\d+)?$/, '').replace(/\.+$/, '')
  if (path.startsWith('/') || path.startsWith('~') || path.includes('://') || path.split('/').includes('..')) return null
  return STEP_REL_PATH.test(path) ? path : null
}

const STEP_LIST_MARK = /^\s*(?:[-*+]|\d+[.)])\s+/
const STEP_MD_LINK = /!?\[[^\]]*\]\([^)]*\)/g
const STEP_CODE_SPAN = /`[^`]*`/g

/** docketship#186: a line that holds only a path, link or code span names no step, so it adds none. */
function isBareStepReference(line: string): boolean {
  const rest = line.replace(STEP_LIST_MARK, '').replace(STEP_MD_LINK, ' ').replace(STEP_CODE_SPAN, ' ').replace(STEP_LINK, ' ').replace(STEP_PATH, ' ')
  return line.trim() !== '' && !/\w/.test(rest)
}

/** src/core/message-steps.ts messageSteps: the steps of a message, or null when it holds no fenced shell block, file path or link. */
export function messageSteps(body: string): MessageSteps | null {
  const commands: string[] = []
  const prose: string[] = []
  let fence: { close: string; take: boolean; lines: string[] } | null = null
  for (const line of body.split('\n')) {
    if (fence !== null) {
      if (line.trim().startsWith(fence.close)) {
        const block = fence.lines.join('\n').trim()
        if (fence.take && block !== '') commands.push(block)
        fence = null
      } else fence.lines.push(line.trimEnd())
      continue
    }
    const open = STEP_FENCE.exec(line)
    if (open !== null) { fence = { close: open[1]!, take: STEP_SHELL_LANGS.has((open[2] ?? '').toLowerCase()), lines: [] }; continue }
    prose.push(line)
  }
  const text = prose.filter((line) => !isBareStepReference(line)).join('\n')
  const links = uniqueSteps(text.match(STEP_LINK) ?? [])
  const withoutLinks = text.replace(STEP_LINK, ' ')
  const absolute = [...withoutLinks.matchAll(STEP_PATH)].map((m) => ({ at: m.index, path: m[1]!.replace(/\.+$/, '') })).filter(({ path }) => (path.split('/').length > 2 || /\.\w+$/.test(path)) && !EPHEMERAL_PATH.test(path))
  const relative = [...withoutLinks.matchAll(STEP_REL_CODE_SPAN), ...withoutLinks.matchAll(STEP_REL_MD_LINK)].flatMap((m) => { const path = stepRepoRelativePath(m[1]!); return path === null ? [] : [{ at: m.index, path }] })
  const paths = uniqueSteps([...absolute, ...relative].sort((a, b) => a.at - b.at).map(({ path }) => path))
  return commands.length === 0 && paths.length === 0 && links.length === 0 ? null : { commands, paths, links }
}
