// docketship#2341 (reqts/thread-replay.md, story 1): `GET /api/threads/{id}/replay` joins the records docketship already keeps for one thread into one list ordered by time.
// It reads the row log of the thread's subjects, the thread's launch and automation records and the thread's T3 messages and runs from the agent link. It writes nothing.
import { BadRequest, NotFound } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { AutomationRecord, LaunchRecord, LedgerSnapshot } from '../../../src/core/model.ts'
import { subjectOf as subjectOfThreadId } from '../../../src/core/work.ts'
import { rowLogSubjectOf, rowLogSummary, type RowLogEntry } from './rows/row-log.ts'
import type { RowLogReader } from './row-log-service.ts'
import { ThreadReplayQuerySchema } from './schemas.ts'
import type { HeldThread } from './thread-store.ts'

/** The part of docketship a replay item came from. */
type ReplaySource = 'rowlog' | 'launch' | 'automation' | 't3'

export interface ReplayItem {
  /** When it happened, as the source recorded it. */
  at: string
  source: ReplaySource
  /** `<layer>.<kind>` for a row log entry, `launch.<launch kind>`, `rule.<rule>`, `message.<role>` or `run.<status>`. */
  kind: string
  /** The subject key the item concerns; the thread id when the thread has no known subject. */
  subject: string
  /** One line of text. */
  summary: string
  /** The record behind the item. Present only at `level=detail`. */
  detail?: Record<string, unknown>
}

/** What the hub supplies besides the agent link and the row log. Both default to nothing. */
export interface ReplayOptions {
  /** The merged ledger: launches (own and foreign), adopted threads and automation records. */
  ledger?: () => LedgerSnapshot
}

export interface ReplayDeps {
  /** The thread as the agent link holds it, or undefined when no machine does. */
  thread(threadId: string): Promise<HeldThread | undefined>
  rowLog: RowLogReader
  ledger: () => LedgerSnapshot
}

/** The order of items recorded at the same instant. */
const SOURCE_ORDER: readonly ReplaySource[] = ['launch', 'rowlog', 'automation', 't3']

const SUMMARY_TEXT_MAX = 100

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()
const clip = (text: string): string => (text.length > SUMMARY_TEXT_MAX ? `${text.slice(0, SUMMARY_TEXT_MAX - 1)}…` : text)

/** The launch records (own, then foreign) of one thread, a record held by both read once. */
const launchesOf = (ledger: LedgerSnapshot, threadId: string): LaunchRecord[] => {
  const seen = new Set<string>()
  return [...ledger.launches, ...(ledger.foreign ?? [])].filter((launch) => {
    if (launch.threadId !== threadId) return false
    const id = `${launch.subjectKey}\u0000${launch.kind}\u0000${launch.createdAt}`
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

/** The subjects a thread works on: its adopted subject, its launches' subjects and the stories a cleanup launch covers, then the subject its id names (a hand thread). */
const subjectsOf = (ledger: LedgerSnapshot, threadId: string, launches: readonly LaunchRecord[]): string[] => {
  const named: Array<string | undefined | null> = [ledger.adopted[threadId], ...launches.map((launch) => launch.subjectKey), ...launches.flatMap((launch) => launch.covers ?? []), subjectOfThreadId(threadId)]
  return [...new Set(named.filter((subject): subject is string => typeof subject === 'string' && subject !== ''))]
}

const timeOf = (item: ReplayItem): number => {
  const time = Date.parse(item.at)
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time
}

const withoutKeys = (record: object, keys: readonly string[]): Record<string, unknown> => Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)))

type Detailed = Omit<ReplayItem, 'detail'> & { detail: Record<string, unknown> }

const launchItem = (launch: LaunchRecord): Detailed => ({
  at: launch.createdAt,
  source: 'launch',
  kind: `launch.${launch.kind}`,
  subject: launch.subjectKey,
  summary: oneLine(`${launch.kind} launch on step ${launch.step} for ${launch.subjectKey}${launch.errorCode === null ? '' : `, failed: ${launch.errorCode}`}`),
  // `args` is what a repeat of the launch needs to rebuild it, and the shared store's records do not carry it.
  detail: withoutKeys(launch, ['args']),
})

const automationItem = (record: AutomationRecord, subject: string): Detailed => ({
  at: record.at,
  source: 'automation',
  kind: `rule.${record.rule}`,
  subject,
  summary: oneLine(`${record.rule} ${record.status ?? 'sent'}${record.key === null ? '' : ` (key ${record.key})`}`),
  // `payload` is what a retry needs to rebuild the send.
  detail: withoutKeys(record, ['payload']),
})

const rowLogItem = (entry: RowLogEntry, subject: string): Detailed => ({
  at: entry.at,
  source: 'rowlog',
  kind: `${entry.layer}.${entry.kind}`,
  subject,
  summary: oneLine(rowLogSummary(entry)) || `${entry.layer} ${entry.kind}`,
  detail: { ...entry },
})

const t3Items = (thread: HeldThread, subject: string): Detailed[] => [
  ...thread.messages.map((message): Detailed => ({
    at: message.createdAt,
    source: 't3',
    kind: `message.${message.role}`,
    subject,
    summary: clip(oneLine(`${message.role}: ${message.text}`)),
    detail: { id: message.id, role: message.role, createdBy: message.createdBy, streaming: message.streaming, text: message.text },
  })),
  ...thread.runs.map((run): Detailed => ({
    at: run.requestedAt,
    source: 't3',
    kind: `run.${run.status}`,
    subject,
    summary: clip(oneLine(`run ${run.ordinal} ${run.status}${run.error === undefined || run.error === null || run.error === '' ? '' : `: ${run.error}`}`)),
    detail: { ordinal: run.ordinal, runId: run.runId, status: run.status, ...(run.error === undefined ? {} : { error: run.error }) },
  })),
]

/** The `threads/:id/replay` service. */
export class ThreadReplayService {
  constructor(private readonly deps: ReplayDeps) {}

  /** The thread's timeline, oldest first. Answers 404 for a thread no agent holds and no record names; an empty list for a thread that has no records. */
  async find(params: Params): Promise<ReplayItem[]> {
    const raw: unknown = params.route?.id
    if (typeof raw !== 'string' || raw === '') throw new BadRequest('A thread id is required: GET /api/threads/{id}/replay')
    let threadId: string
    try {
      threadId = decodeURIComponent(raw)
    } catch {
      throw new BadRequest('The thread id in the path is not valid URL encoding')
    }
    const level = ThreadReplayQuerySchema.parse(params.query ?? {}).level ?? 'summary'

    const held = await this.deps.thread(threadId)
    const ledger = this.deps.ledger()
    const launches = launchesOf(ledger, threadId)
    const records = ledger.automation.filter((record) => record.threadId === threadId)
    if (held === undefined && launches.length === 0 && records.length === 0 && ledger.adopted[threadId] === undefined) throw new NotFound(`No thread ${threadId}`)

    const subjects = subjectsOf(ledger, threadId, launches)
    const primary = subjects[0] ?? threadId
    const logs = await Promise.all(subjects.map(async (subject) => ({ subject, entries: await this.deps.rowLog(rowLogSubjectOf(subject)) })))

    const items: Detailed[] = [
      ...launches.map(launchItem),
      ...logs.flatMap(({ subject, entries }) => entries.map((entry) => rowLogItem(entry, subject))),
      ...records.map((record) => automationItem(record, primary)),
      ...(held === undefined ? [] : t3Items(held, primary)),
    ]
    items.sort((a, b) => timeOf(a) - timeOf(b) || SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source))
    return items.map(({ detail, ...item }) => (level === 'detail' ? { ...item, detail } : item))
  }
}
