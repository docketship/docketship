// #976, #1268: which unbound top-level threads settle as hand threads, and why each held one was left out. Pure: the automation runtime calls it with its snapshots.
import { NUDGE_DEADLINE_MS, WAKE_TIMEOUT_MS, nudgeDeadlineOf } from './automation.js'
import { buildLedgerFacts, recordsOf, type LedgerFacts } from './ledger-facts.js'
import { waitingOnLine } from './waiting-on.js'
import { DEFAULT_BUDGETS, isLiveRun } from './model.js'
import type { AutomationAction, GithubSnapshot, LedgerSnapshot, SubjectKey, T3Snapshot, ThreadFacts } from './model.js'
import { bind as bindCore, classifyEnding, currentThread, lastActivityAt, newestAssistantMessage, nudgeCountOf, openSubagents } from './work.js'

const HAND_IDLE_MS = NUDGE_DEADLINE_MS
/** #1651: how long a `settle-hand` record may sit with its thread still open before the settle is sent once more. */
const SETTLE_RESEND_MS = WAKE_TIMEOUT_MS

/** #1268: why `handActions` left a candidate hand thread out of `settle-hand`. */
interface HandHold {
  threadId: string
  reason: string
  /** docketship#5334: false when the thread is no hand thread (a row or a launch of this bridge carries it), so the hub writes no `hand:` log entry for it. */
  hand: boolean
}

/** A hand thread has no row subject; this key is only for identifying its durable action. */
const handSubject = (threadId: string): SubjectKey => `hand:${threadId}`

/** #976: evaluate only genuinely unbound top-level threads, independently of the row automation. */
export function handActions(t3: T3Snapshot, ledger: LedgerSnapshot, bound: ReturnType<typeof bindCore>, now: Date, github: Pick<GithubSnapshot, 'prs' | 'problem'>, facts?: LedgerFacts): { actions: AutomationAction[]; next: number | null; held: HandHold[] } {
  if (t3.problem !== null) return { actions: [], next: null, held: [] }
  const bindings = new Map<string, SubjectKey[]>()
  for (const [subject, threads] of bound) for (const t of threads) bindings.set(t.threadId, [...(bindings.get(t.threadId) ?? []), subject])
  // #1309: `github.prs` lists open PRs only, so a `pr:` binding absent from it is a merged or closed PR with no row to judge the thread. A `manual` link (a person tied the thread to that PR) and a read with GitHub down both keep it live.
  const openPrs = new Set(github.prs.map((p) => p.key.toLowerCase()))
  const rowBindings = (thread: ThreadFacts): SubjectKey[] => {
    const manual = new Set(thread.pullRequests.filter((l) => l.source === 'manual').map((l) => `pr:${l.repo}#${l.number}`))
    return (bindings.get(thread.threadId) ?? []).filter((subject) => !subject.startsWith('pr:') || github.problem !== null || manual.has(subject) || openPrs.has(subject.toLowerCase()))
  }
  const launched = new Set(ledger.launches.map((l) => l.threadId))
  // docketship#4743: each rule below reads one thread's records. A caller that holds the facts of an unchanged ledger passes them; otherwise the ledger is read once here, not once per thread.
  const ledgerFacts = facts ?? buildLedgerFacts(ledger.automation)
  const allThreads = new Map(t3.threads.map((t) => [t.threadId, t]))
  const actions: AutomationAction[] = []
  const held: HandHold[] = []
  let next: number | null = null
  for (const thread of t3.threads) {
    const id = thread.threadId
    // #1268: the branch that left a candidate hand thread out of `settle-hand`, named so `explain hand:<id>` can show it.
    const hold = (reason: string, hand = true): void => void held.push({ threadId: id, reason, hand })
    if (thread.relationshipToParent === 'subagent' || thread.parentThreadId !== null) continue
    if (currentThread([thread]) === null) continue
    const rows = rowBindings(thread)
    if (rows.length > 0) {
      hold(`bound to a row: ${rows.join(', ')}`, false)
      continue
    }
    if (launched.has(id)) {
      hold('the bridge launched it (a launch record exists)', false)
      continue
    }
    if (thread.environmentId !== undefined && t3.environments?.some((e) => e.id === thread.environmentId)) {
      hold('runs in a remote environment this bridge did not launch')
      continue
    }
    if (thread.openUserInput !== null) {
      hold('open question: the thread waits on a person')
      continue
    }
    if (thread.openTool != null) {
      hold('open tool call')
      continue
    }
    if (thread.missingWorktree != null) {
      hold('its worktree is missing')
      continue
    }
    if (openSubagents(thread).length > 0) {
      hold('a subagent is still open')
      continue
    }
    if (thread.messages.some((m) => m.streaming)) {
      hold('a message is still streaming')
      continue
    }
    const runs = [...thread.runs].sort((a, b) => b.ordinal - a.ordinal)
    const newest = runs[0]
    if (newest === undefined) {
      hold('the thread has no run')
      continue
    }
    // #1028: a hand thread that ended cancelled or interrupted is as finished as one that completed; the 2026-10-29 audit
    // found six of nine open hand threads in exactly those states, idle for days. A `failed` run stays out: it is a
    // failure the owner has not seen, and settling it would hide the thread that could explain it.
    if (!['completed', 'interrupted', 'cancelled'].includes(newest.status)) {
      hold(`newest run is ${newest.status}, not completed, interrupted or cancelled`)
      continue
    }
    if (runs.some((r) => isLiveRun(r.status))) {
      hold('an older run is still going')
      continue
    }
    if (classifyEnding(thread, newest, { nudgeCapReached: false }).kind === 'question-cancelled') {
      hold('its question was cancelled')
      continue
    }
    const message = newestAssistantMessage(thread, false)
    const own = recordsOf(ledgerFacts, id)
    const sentIds = new Set(own.flatMap((r) => r.messageId != null ? [r.messageId] : []))
    if (message === null) {
      hold('no finished assistant message')
      continue
    }
    if (thread.messages.some((m) => m.role === 'user' && m.createdBy !== 'docketship' && !sentIds.has(m.id) && Date.parse(m.createdAt) > Date.parse(message.createdAt))) {
      hold('a person wrote after the newest assistant message')
      continue
    }
    if (thread.messages.some((m) => !Number.isFinite(Date.parse(m.createdAt)))) {
      hold('a message has no readable time')
      continue
    }
    if (waitingOnLine(message.text) !== '') {
      hold('the newest assistant message ends in a WAITING ON line')
      continue
    }
    // #1651: each ledger condition names itself. A settle-hand record keeps the thread held until it is older than the resend deadline; one resend is allowed, so a second record holds for good.
    const pendingRule = ['nudge', 'goal', 'wake'].find((rule) => own.some((r) => r.status === 'pending' && r.rule === rule))
    if (pendingRule !== undefined) {
      hold(`the ledger holds a pending ${pendingRule}`)
      continue
    }
    const settles = own.filter((r) => r.rule === 'settle-hand').sort((a, b) => Date.parse(b.attemptedAt ?? b.at) - Date.parse(a.attemptedAt ?? a.at))
    if (settles.length > 0) {
      const sentAt = Date.parse(settles[0]!.attemptedAt ?? settles[0]!.at)
      const resendAt = sentAt + SETTLE_RESEND_MS
      if (settles[0]!.status === 'pending') {
        hold(`the ledger holds a pending settle-hand record from ${settles[0]!.attemptedAt ?? settles[0]!.at}`)
        continue
      }
      if (settles.length > 1) {
        hold(`the ledger holds ${settles.length} settle-hand records, the settle was resent once and the thread is still open`)
        continue
      }
      if (!Number.isFinite(sentAt)) {
        hold('the ledger holds a settle-hand record with no readable time')
        continue
      }
      if (resendAt > now.getTime()) {
        hold(`the ledger holds a settle-hand record sent ${new Date(sentAt).toISOString()}; the settle can be resent after ${new Date(resendAt).toISOString()}`)
        next = next === null ? resendAt : Math.min(next, resendAt)
        continue
      }
    }
    const activity = Math.max(Date.parse(lastActivityAt(thread, allThreads)), Date.parse(newest.requestedAt))
    if (!Number.isFinite(activity)) {
      hold('no readable last-activity time')
      continue
    }
    const nudged = nudgeDeadlineOf(thread, own)
    const deadline = Math.max(activity + HAND_IDLE_MS, nudged ?? 0)
    if (deadline > now.getTime()) {
      hold(`idle window open until ${new Date(deadline).toISOString()}`)
      next = next === null ? deadline : Math.min(next, deadline)
      continue
    }
    // A question can precede a closing sentence. Ignore code and URLs, not prose questions.
    const prose = message.text.replace(/```[\s\S]*?```|`[^`]*`|https?:\/\/\S+/g, '')
    if (prose.includes('?') || /\bwhether to\b/i.test(prose)) {
      if (nudged !== null) {
        actions.push({ rule: 'settle-hand', threadId: id, subject: handSubject(id) })
        continue
      }
      const nudges = nudgeCountOf(thread, own)
      if (nudges < DEFAULT_BUDGETS.nudgeCap && !own.some((r) => r.rule === 'nudge' && r.key === message.id)) {
        actions.push({ rule: 'nudge', threadId: id, subject: handSubject(id), count: nudges + 1, messageId: message.id })
      } else hold('the newest assistant message ends in a question and the nudge cap is spent or the nudge is sent')
      continue
    }
    actions.push({ rule: 'settle-hand', threadId: id, subject: handSubject(id) })
  }
  return { actions, next, held }
}
