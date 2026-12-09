// docketship#2339 (reqts/thread-replay.md, story 5): the journal as something an AI reads. A filter over events across threads, a compact markdown and a JSONL rendering, and the briefs of the
// three review threads. Pure functions over `JournalEvent`s; journal-service.ts holds the routes that call them. Events hold ids and digests, never message bodies, so an export carries none.
import { z } from 'zod'
import type { JournalEvent } from './journal-event.ts'

const ExportFormatSchema = z.enum(['markdown', 'jsonl', 'json'])

/** Most events one export returns. */
const MAX_EXPORT_EVENTS = 10_000
/** Events a review brief carries when the filter sets no `limit`. */
export const DEFAULT_BRIEF_EVENTS = 500
/** Characters of export a review brief carries before it lists the events it left out. */
export const BRIEF_EXPORT_CHARS = 60_000

const Count = z.coerce.number().int().min(0)

/** The filter fields shared by the query and the review-all body. A query string arrives as text, a JSON body as numbers; both parse. */
const filterShape = {
  /** A rule name such as `nudge`: matches the events `rule.nudge` and `delivery.nudge`, and an event whose kind is exactly `nudge`. */
  rule: z.string().min(1).optional(),
  outcome: z.string().min(1).optional(),
  /** Keeps events that took at least this long. */
  minDurationMs: Count.optional(),
  /** Keeps a thread only when one kind repeats at least this many times among its matching events. */
  minLoops: z.coerce.number().int().min(1).optional(),
  since: z.iso.datetime().optional(),
  until: z.iso.datetime().optional(),
  /** Keeps the newest events when more match. */
  limit: z.coerce.number().int().min(1).max(MAX_EXPORT_EVENTS).optional(),
}

export const JournalQuerySchema = z.strictObject({ ...filterShape, format: ExportFormatSchema.optional() })
type JournalQuery = z.infer<typeof JournalQuerySchema>

/** The body of `POST /api/journal:review`: the filter, and the repo the review thread starts in. */
export const JournalReviewDataSchema = z.strictObject({ ...filterShape, repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'repo is owner/name').optional() })
export type JournalReviewData = z.infer<typeof JournalReviewDataSchema>

export const ThreadExportQuerySchema = z.strictObject({ format: ExportFormatSchema.optional() })

export interface FilteredEvents {
  /** Events that matched, before `limit`. */
  total: number
  /** Threads among the events that matched. */
  threads: number
  /** The newest `limit` matches, oldest first. */
  events: JournalEvent[]
}

type Filter = Omit<JournalQuery, 'format'>

const ruleMatches = (kind: string, rule: string): boolean => kind === rule || kind === `rule.${rule}` || kind === `delivery.${rule}`

/** The kinds that repeat in `events`, most repeated first, each with its count. */
const loopsOf = (events: readonly JournalEvent[]): Array<[string, number]> => {
  const counts = new Map<string, number>()
  for (const event of events) counts.set(event.kind, (counts.get(event.kind) ?? 0) + 1)
  return [...counts].filter(([, count]) => count >= 2).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
}

const byThread = (events: readonly JournalEvent[]): Map<string, JournalEvent[]> => {
  const groups = new Map<string, JournalEvent[]>()
  for (const event of events) groups.set(event.threadId, [...(groups.get(event.threadId) ?? []), event])
  return groups
}

export function filterEvents(events: readonly JournalEvent[], filter: Filter): FilteredEvents {
  let kept = events.filter(
    (event) =>
      (filter.rule === undefined || ruleMatches(event.kind, filter.rule)) &&
      (filter.outcome === undefined || event.outcome === filter.outcome) &&
      (filter.minDurationMs === undefined || event.durationMs >= filter.minDurationMs) &&
      (filter.since === undefined || event.at >= filter.since) &&
      (filter.until === undefined || event.at <= filter.until),
  )
  if (filter.minLoops !== undefined) {
    const minLoops = filter.minLoops
    const looping = new Set([...byThread(kept)].filter(([, own]) => (loopsOf(own)[0]?.[1] ?? 1) >= minLoops).map(([threadId]) => threadId))
    kept = kept.filter((event) => looping.has(event.threadId))
  }
  return { total: kept.length, threads: new Set(kept.map((event) => event.threadId)).size, events: filter.limit === undefined ? kept : kept.slice(-filter.limit) }
}

/** The filter as `rule=nudge outcome=failed`, for a heading or a title; `all events` when it sets nothing. */
export const describeFilter = (filter: Filter): string => {
  const parts = (['rule', 'outcome', 'minDurationMs', 'minLoops', 'since', 'until', 'limit'] as const).flatMap((key) => (filter[key] === undefined ? [] : [`${key}=${filter[key]}`]))
  return parts.length === 0 ? 'all events' : parts.join(' ')
}

const CLIP = 160
const clip = (facts: Record<string, unknown>): string => {
  const text = JSON.stringify(facts)
  return text.length > CLIP ? `${text.slice(0, CLIP - 3)}...` : text
}

const eventLine = (event: JournalEvent): string => {
  const inputs = Object.keys(event.inputs).length === 0 ? '' : ` in=${clip(event.inputs)}`
  const output = Object.keys(event.output).length === 0 ? '' : ` out=${clip(event.output)}`
  return `- ${event.at} ${event.kind} -> ${event.outcome} (${event.durationMs}ms) event=${event.eventId} cause=${event.causeId}${inputs}${output}`
}

const threadBlock = (threadId: string, events: readonly JournalEvent[], level: '#' | '##'): { head: string[]; lines: string[] } => {
  const first = events[0]
  const last = events[events.length - 1]
  const repeated = loopsOf(events)
  const head = [`${level} Thread ${threadId}`, `Subject: ${first?.subject ?? 'unknown'}. Events: ${events.length}. ${first?.at ?? ''} to ${last?.at ?? ''}.`]
  if (repeated.length > 0) head.push(`Repeated steps: ${repeated.map(([kind, count]) => `${kind} x${count}`).join(', ')}`)
  return { head, lines: events.map(eventLine) }
}

export interface RenderOptions {
  /** Stops listing events once the text passes this many characters, and says how many it left out. */
  maxChars?: number
}

/** Appends `lines` to `out` until `maxChars`; returns how many lines it left out. */
const fit = (out: string[], used: { n: number }, lines: readonly string[], maxChars: number | undefined): number => {
  for (const [index, line] of lines.entries()) {
    if (maxChars !== undefined && used.n + line.length + 1 > maxChars) return lines.length - index
    out.push(line)
    used.n += line.length + 1
  }
  return 0
}

/** One thread as compact markdown: a heading, its repeated steps, then one line per event, oldest first. */
export function threadMarkdown(threadId: string, events: readonly JournalEvent[], options: RenderOptions = {}): string {
  const { head, lines } = threadBlock(threadId, events, '#')
  const out = [...head, '']
  const used = { n: out.join('\n').length }
  const omitted = fit(out, used, lines, options.maxChars)
  if (omitted > 0) out.push(`(${omitted} more events omitted)`)
  return `${out.join('\n')}\n`
}

/** A filtered set as compact markdown: a heading with the filter and counts, then one section per thread. */
export function journalMarkdown(result: FilteredEvents, filter: Filter, options: RenderOptions = {}): string {
  const out = ['# Journal export', `Filter: ${describeFilter(filter)}. Events shown: ${result.events.length} of ${result.total} matched, across ${result.threads} threads.`]
  const used = { n: out.join('\n').length }
  let omitted = 0
  for (const [threadId, events] of byThread(result.events)) {
    const { head, lines } = threadBlock(threadId, events, '##')
    if (omitted > 0) {
      omitted += lines.length
      continue
    }
    out.push('', ...head)
    used.n += head.join('\n').length + 2
    omitted += fit(out, used, lines, options.maxChars)
  }
  if (omitted > 0) out.push('', `(${omitted} more events omitted)`)
  return `${out.join('\n')}\n`
}

export const eventsJsonl = (events: readonly JournalEvent[]): string => (events.length === 0 ? '' : `${events.map((event) => JSON.stringify(event)).join('\n')}\n`)

export type ReviewMode = 'thread' | 'kind' | 'improve'

const ASK_REVIEW = [
  'Review this docketship journal export. Answer in three parts:',
  '1. What happened: the steps in order, in plain English.',
  '2. Where it went wrong: the first step that failed, was lost, repeated or stalled, with its event id and cause id.',
  '3. What to change: the rule, brief or setting to change, as a concrete proposal.',
]
const ASK_KIND = [
  'Review this docketship journal export, which covers several threads. Answer in three parts:',
  '1. What happened: the steps the threads share, in plain English.',
  '2. Where it went wrong: the steps that fail, are lost, repeat or stall in more than one thread, with event ids and thread ids.',
  '3. What to change: the rule, brief or setting behind the shared failure, as a concrete proposal.',
]
const ASK_IMPROVE = [
  'Find the worst steps in this docketship journal export (failed, lost, slowest, repeated) and name the rule or brief behind each.',
  'Rules live in packages/hub/src/automation-*.ts; briefs live in src/templates/.',
  'Propose a change to that rule or brief as a diff in your reply, and name the step it fixes.',
]
const GUARD = [
  'Journal events hold message ids and digests, never message bodies; read the thread in T3 when you need its text.',
  'This thread reports only. Do not apply any change, edit a file or open a PR.',
]

/** The first message of a review thread: what to answer, the guard, then the export. `scope` names what the export covers. */
export function reviewBrief(mode: ReviewMode, scope: string, exported: string): string {
  const ask = mode === 'thread' ? ASK_REVIEW : mode === 'kind' ? ASK_KIND : ASK_IMPROVE
  return [...ask, ...GUARD, '', `Scope: ${scope}`, '', exported].join('\n')
}

export const reviewTitle = (mode: ReviewMode, scope: string): string => (mode === 'improve' ? `Improve the rules behind ${scope}` : `Review ${scope}`)
