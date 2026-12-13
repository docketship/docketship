// docketship#2337 (reqts/thread-replay.md, story 3): the writers that fill the hub's event journal (journal.ts). One writer per source, each a small function the source calls after its own work:
// `automation` wraps the hub's automation record writer (one event per decision), `delivery` is the delivery loop's attempt hook, `verb` is the row action log's hook (launches and verbs),
// `inbound` diffs what an agent reports against the held thread, and `budget` is the story budget's entry hook. A journal failure warns and changes nothing the source did.
// Events carry ids, digests and counts, never message text. An event with no thread is written under its subject key, and an event with no known subject under its thread id.
import { createHash } from 'node:crypto'
import type { AgentLinkThread } from '@docketship/contracts'
import type { StoryBudgetEntry } from '../../../src/budget/story-budget.ts'
import type { AutomationRecord, LedgerSnapshot, ThreadFacts } from '../../../src/core/model.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { DeliveryAttempt } from './automation-delivery.ts'
import type { Journal, JournalEventInput } from './journal.ts'
import { ROW_LAUNCH_VERBS } from './row-launch-verbs.ts'
import type { AutomationWriter } from './row-thread-verbs.ts'

/** What a row verb did, as `withActionLog` reports it. */
export interface VerbAttempt {
  op: string
  /** The row's percent-decoded subject key. */
  subject: string
  requestId: string
  actor: 'james' | 'autostart' | 'automation'
  args: Record<string, unknown>
  durationMs: number
  outcome: 'accepted' | 'refused' | 'failed'
  httpStatus: number
  resultThreadId?: string | undefined
  reason?: string | undefined
  error?: string | undefined
}

export interface JournalWritersDeps {
  journal: Pick<Journal, 'append'>
  now: () => Date
  warn: (message: string) => void
  /** The story, PR or epic key a thread is bound to, or undefined when none is known. */
  subjectOf: (threadId: string) => string | undefined
  /** The facts a rule saw for one thread: `ruleInputsOf` over the hub's current threads and ledger. */
  inputsOf: (threadId: string) => Record<string, unknown> | Promise<Record<string, unknown>>
  /** The thread a subject's newest launch started, or undefined. A verb on a row with no launch result is journaled on it. */
  threadOfSubject?: (subject: string) => string | undefined
  /** The rule whose automation record sent message `messageId` to `threadId`, or undefined when docketship did not send it. */
  ruleOfMessage?: (threadId: string, messageId: string) => string | undefined
  /** docketship#67: when GitHub opened pull request `repo#number`, or undefined when the mirror does not hold it. The `t3.pr-link` event stores it beside the link time. */
  prOpenedAt?: (repo: string, number: number) => string | undefined
}

export interface JournalWriters {
  /** The record writer, plus one `rule.<rule>` event for each record that is a decision: the first write of a record, not its resend count, its sent mark or its drop. */
  automation(inner: AutomationWriter): AutomationWriter
  /** One `delivery.<rule>` event per send attempt and per drop. */
  delivery(attempt: DeliveryAttempt): Promise<void>
  /** One `launch.<op>` event per launch verb and one `verb.<op>` event per other row verb. */
  verb(attempt: VerbAttempt): Promise<void>
  /** `t3.message`, `t3.wake`, `t3.run.start`, `t3.run.end` and `t3.pr-link` for what changed between the held copy of a thread and the agent's report. With no held copy nothing is written, unless `announce` says the thread is new. */
  inbound(machineId: string, held: AgentLinkThread | undefined, next: AgentLinkThread, options?: { announce?: boolean }): Promise<void>
  /** One `budget.<kind>` event per story-budget entry. */
  budget(story: string, entry: StoryBudgetEntry): Promise<void>
}

const TERMINAL_RUN = new Set(['completed', 'interrupted', 'failed', 'cancelled', 'rolled_back'])
const LIVE_RUN = new Set(['starting', 'running', 'waiting'])

/** The launch verbs write `launch.<op>` events; every other row verb writes `verb.<op>`. */
const LAUNCH_OPS: ReadonlySet<string> = new Set(ROW_LAUNCH_VERBS)

/** docketship#67: a link counts as the thread claiming the PR when its source is not `branch` (matched by head ref, no thread action) or `stack-dismissed`. */
const isClaimingLink = (link: { source: string }): boolean => link.source !== 'branch' && link.source !== 'stack-dismissed'

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

/** JSON with object keys sorted, so equal facts give equal text. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/**
 * The facts the automation rules read for one thread (the thread's runs and message ids, the automation records and launches naming it) and the digest of them. The digest is over the same
 * facts `due()` is given for that thread: its thread facts, its launches and its automation records. A message is its id, role and author; no text.
 */
export function ruleInputsOf(from: { threads: readonly ThreadFacts[]; ledger: LedgerSnapshot }, threadId: string): { digest: string; thread: Record<string, unknown> | null; automation: Array<{ rule: string; key: string | null; status: string | null; attempts: number | null }>; launches: Array<{ kind: string; subjectKey: string; attempts: number; branch: string | null }> } {
  const held = from.threads.find((t) => t.threadId === threadId)
  const thread = held === undefined ? null : {
    settledAt: held.settledAt,
    archivedAt: held.archivedAt,
    updatedAt: held.updatedAt,
    branch: held.branch,
    openUserInput: held.openUserInput !== null,
    runs: held.runs.map((r) => ({ ordinal: r.ordinal, status: r.status })),
    messages: held.messages.map((m) => ({ id: m.id, role: m.role, createdBy: m.createdBy })),
    pullRequests: held.pullRequests.map((p) => `${p.repo}#${p.number}`),
  }
  const automation = from.ledger.automation.filter((r) => r.threadId === threadId).map((r) => ({ rule: r.rule, key: r.key, status: r.status ?? null, attempts: r.attempts ?? null }))
  const launches = [...from.ledger.launches, ...(from.ledger.foreign ?? [])].filter((l) => l.threadId === threadId).map((l) => ({ kind: l.kind, subjectKey: l.subjectKey, attempts: l.attempts, branch: l.branch }))
  return { digest: sha256(stable({ thread, automation, launches })), thread, automation, launches }
}

/** Whether `record` is the first write of a decision: not a resend's attempt count and not the sent or dropped mark of a record the delivery loop already wrote. */
function isDecision(record: AutomationRecord): boolean {
  const attempts = record.attempts ?? 1
  if (attempts > 1) return false
  return !(record.attempts !== undefined && record.status !== undefined && record.status !== 'pending')
}

export function createJournalWriters(deps: JournalWritersDeps): JournalWriters {
  const subjectFor = (threadId: string): string => deps.subjectOf(threadId) ?? threadId
  const append = async (input: JournalEventInput): Promise<void> => {
    try {
      await deps.journal.append(input)
    } catch (error) {
      deps.warn(`journal: the ${input.kind} event for ${input.threadId} was not written: ${errorMessage(error)}`)
    }
  }
  const at = (): string => deps.now().toISOString()
  const safeInputs = async (threadId: string): Promise<Record<string, unknown>> => {
    try {
      return await deps.inputsOf(threadId)
    } catch (error) {
      deps.warn(`journal: the inputs for ${threadId} were not read: ${errorMessage(error)}`)
      return { digest: null }
    }
  }

  return {
    automation(inner) {
      return {
        mark: (id, status, record) => inner.mark(id, status, record),
        ...(inner.pending === undefined ? {} : { pending: () => inner.pending!() }),
        async record(id, record) {
          await inner.record(id, record)
          if (!isDecision(record)) return
          await append({
            threadId: record.threadId,
            subject: subjectFor(record.threadId),
            kind: `rule.${record.rule}`,
            source: 'automation',
            at: at(),
            durationMs: 0,
            inputs: await safeInputs(record.threadId),
            output: { key: record.key, value: record.value, messageId: record.messageId ?? null },
            outcome: record.status ?? 'recorded',
            causeId: id,
          })
        },
      }
    },

    async delivery({ id, record, outcome, durationMs, error, agent, reason }) {
      await append({
        threadId: record.threadId,
        subject: subjectFor(record.threadId),
        kind: `delivery.${record.rule}`,
        source: 'delivery',
        at: at(),
        durationMs,
        inputs: { attempt: record.attempts ?? 1, key: record.key },
        output: { ...(error === undefined ? {} : { error }), ...(reason === undefined ? {} : { reason }), messageId: record.messageId ?? null, ...(agent === undefined ? {} : agent) },
        outcome,
        causeId: id,
      })
    },

    async verb(attempt) {
      const threadId = attempt.resultThreadId ?? deps.threadOfSubject?.(attempt.subject) ?? attempt.subject
      const launch = LAUNCH_OPS.has(attempt.op)
      await append({
        threadId,
        subject: attempt.subject,
        // reqts/parallel-attempts.md: the attempt verbs write `attempts.<verb>` events.
        kind: attempt.op === 'start-attempts' ? 'attempts.start' : attempt.op === 'keep-attempt' ? 'attempts.keep' : `${launch ? 'launch' : 'verb'}.${attempt.op}`,
        source: launch ? 'launch' : 'verb',
        at: at(),
        durationMs: attempt.durationMs,
        inputs: { requestId: attempt.requestId, actor: attempt.actor, args: attempt.args },
        output: {
          httpStatus: attempt.httpStatus,
          ...(attempt.resultThreadId === undefined ? {} : { resultThreadId: attempt.resultThreadId }),
          ...(attempt.reason === undefined ? {} : { reason: attempt.reason }),
          ...(attempt.error === undefined ? {} : { error: attempt.error }),
        },
        outcome: attempt.outcome,
        causeId: attempt.requestId,
      })
    },

    async inbound(machineId, held, next, options = {}) {
      if (held === undefined && options.announce !== true) return
      const seenMessages = new Set((held?.messages ?? []).map((m) => m.id))
      const seenRuns = new Map((held?.runs ?? []).map((r) => [r.ordinal, r.status]))
      const base = { threadId: next.threadId, subject: subjectFor(next.threadId), source: 't3', durationMs: 0 }
      for (const message of next.messages) {
        if (seenMessages.has(message.id)) continue
        const rule = deps.ruleOfMessage?.(next.threadId, message.id)
        await append({ ...base, kind: rule === 'wake' ? 't3.wake' : 't3.message', at: message.createdAt, inputs: { machineId }, output: { messageId: message.id, role: message.role, createdBy: message.createdBy, ...(rule === undefined ? {} : { rule }) }, outcome: 'received' })
      }
      // docketship#67: the first report that shows a claiming PR link records the PR's open time and the hub's time of seeing the link; `FIX_NEW_PR_WAIT_MS` is set from these gaps.
      const seenLinks = new Set((held?.pullRequests ?? []).filter(isClaimingLink).map((l) => `${l.repo.toLowerCase()}#${l.number}`))
      for (const pr of next.pullRequests ?? []) {
        if (!isClaimingLink(pr) || seenLinks.has(`${pr.repo.toLowerCase()}#${pr.number}`)) continue
        const linkedAt = at()
        const prOpenedAt = deps.prOpenedAt?.(pr.repo, pr.number) ?? null
        const delayMs = prOpenedAt === null || Number.isNaN(Date.parse(prOpenedAt)) ? null : Date.parse(linkedAt) - Date.parse(prOpenedAt)
        await append({ ...base, subject: `pr:${pr.repo}#${pr.number}`, kind: 't3.pr-link', at: linkedAt, inputs: { machineId }, output: { repo: pr.repo, number: pr.number, linkSource: pr.source, prOpenedAt, linkedAt, delayMs }, outcome: 'linked' })
      }
      for (const run of next.runs) {
        const before = seenRuns.get(run.ordinal)
        if (before === run.status) continue
        const started = before === undefined || !LIVE_RUN.has(before)
        const live = LIVE_RUN.has(run.status)
        const ended = TERMINAL_RUN.has(run.status) && before !== undefined && !TERMINAL_RUN.has(before)
        if (live && started) await append({ ...base, kind: 't3.run.start', at: at(), inputs: { machineId }, output: { runId: run.runId, ordinal: run.ordinal, status: run.status }, outcome: run.status })
        else if (ended) await append({ ...base, kind: 't3.run.end', at: at(), inputs: { machineId }, output: { runId: run.runId, ordinal: run.ordinal, status: run.status, ...(run.error == null ? {} : { error: run.error }) }, outcome: run.status })
      }
    },

    async budget(story, entry) {
      const threadId = entry.kind === 'launch' ? entry.threadId : deps.threadOfSubject?.(story) ?? story
      const { kind: _kind, at: _at, ...facts } = entry
      await append({
        threadId,
        subject: story,
        kind: `budget.${entry.kind}`,
        source: 'budget',
        at: entry.at,
        durationMs: 0,
        inputs: {},
        output: facts,
        outcome: entry.kind === 'park' ? 'parked' : 'recorded',
      })
    },
  }
}
