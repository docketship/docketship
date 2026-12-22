// docketship#5286 (reqts/row-lifecycle.md §5.3, settle-closed): which threads of a closed issue or PR may be settled whatever their ending. Pure: the hub runner reads
// GitHub, the pending requests and the row log. Every condition that keeps the owner's threads out of the sweep must be proven; a missing read holds the thread.
// docketship#5398: a thread the owner launched, pressed on or replied to from the picker is held until it has been quiet for `OWNER_QUIET_MS`.

import { threadRowsOf } from './automation.js'
import { isSettledRun, type AutomationRecord, type GithubSnapshot, type LaunchRecord, type Row, type SnoozeRecord, type SubjectKey, type ThreadFacts } from './model.js'
import { openSubagents, subjectOf } from './work.js'
import { storyOfSubject } from './attempt-launch.js'
import { aliasSubject } from './repo-alias.js'
import { storyNumberOfBranch } from './story-branch.js'

/** One issue or PR whose closed state the sweep reads. */
export interface SweepRef {
  subject: SubjectKey
  kind: 'story' | 'epic' | 'pr'
  repo: string
  number: number
}

/** A thread that passes every local condition. */
export interface SweepCandidate {
  threadId: string
  subject: SubjectKey
  /** The thread's subject first, then every launched, linked and recorded issue or PR of its work: each must read closed or merged. */
  refs: SweepRef[]
  /**
   * The subjects of the thread's work and of `more`, under every name an owner press or snooze may be filed under (repo spelling, renamed slug, attempt's story, story or epic key),
   * for the row log. Null when one of them is open in the snapshot, snoozed, named by an open PR, or has a row that carries the thread.
   */
  check(more: readonly SubjectKey[]): SubjectKey[] | null
  /** docketship#5398: every message and run request of the thread is `OWNER_QUIET_MS` old, so an older picker launch, press or reply no longer holds it. False when no message dates it. */
  quiet: boolean
}

export interface SweepInput {
  threads: readonly ThreadFacts[]
  launches: readonly LaunchRecord[]
  adopted: Readonly<Record<string, unknown>>
  snoozes: readonly SnoozeRecord[]
  automation: readonly AutomationRecord[]
  github: Pick<GithubSnapshot, 'issues' | 'prs'>
  rowOf: (key: SubjectKey) => Row | undefined
  now: Date
}

const SUBJECT = /^(story|epic|pr):([^#]+)#([1-9]\d*)$/

/** The issue or PR a subject names, under the repo's current slug; an attempt reads as its story. Null for any other subject. */
export function sweepRefOf(key: string): SweepRef | null {
  const subject = aliasSubject(storyOfSubject(key as SubjectKey)) as SubjectKey
  const match = SUBJECT.exec(subject)
  return match === null ? null : { subject, kind: match[1] as SweepRef['kind'], repo: match[2]!, number: Number(match[3]) }
}

/** docketship#5286, docketship#5398: the owner may still be on a thread he opened, launched, pressed on or replied to this recently. */
export const OWNER_QUIET_MS = 24 * 60 * 60_000

/** False for a time that has not been quiet that long, and for an unreadable one. */
const quietSince = (at: string, now: Date): boolean => now.getTime() - Date.parse(at) >= OWNER_QUIET_MS

/** False only for a time that has passed: a snooze with no end, or with an unreadable one, still holds. */
const snoozedAt = (until: string | null, now: Date): boolean => until === null || !(Date.parse(until) <= now.getTime())

const carries = (row: Row, threadId: string): boolean =>
  threadRowsOf(row).some((r) => r.state.kind === 'busy' && 'thread' in r.state.work && r.state.work.thread.threadId === threadId)

/** The thread's own conditions: open, top level, every run over, nothing waiting inside it, and proof that the owner never typed in it. */
function threadHeld(thread: ThreadFacts, now: Date): boolean {
  return thread.settledAt !== null || thread.archivedAt !== null || thread.deletedAt !== null
    || thread.parentThreadId !== null || thread.relationshipToParent === 'subagent'
    || thread.pinnedAt != null || thread.autoSettleDisabledAt != null || thread.lastGoodAt !== undefined
    || thread.ownerTyped !== false || thread.serverUserMessages === undefined
    || (thread.lastVisitedAt !== null && !quietSince(thread.lastVisitedAt, now))
    || thread.openedAt === undefined || (thread.openedAt !== null && !quietSince(thread.openedAt, now))
    || (thread.snoozedUntil != null && snoozedAt(thread.snoozedUntil, now))
    || thread.runs.length === 0 || !thread.runs.every((r) => isSettledRun(r.status))
    || thread.messages.some((m) => m.streaming)
    || thread.openUserInput !== null || thread.openTool != null || openSubagents(thread).length > 0
}

/**
 * docketship#316: true when no repair may touch the thread, whatever its subject reads. The thread's own conditions (`threadHeld`) hold it, and so does any sign that the owner started it
 * or typed in it: no launch record, a cleanup launch, a launch autostart did not press, or a user message the server sent that no record of `sent` names. No quiet period lifts the hold.
 */
export function ownerHoldsThread(thread: ThreadFacts, launches: readonly LaunchRecord[], sent: ReadonlySet<string>, now: Date): boolean {
  if (threadHeld(thread, now)) return true
  const own = launches.filter((l) => l.threadId === thread.threadId)
  return own.length === 0 || own.some((l) => l.kind === 'cleanup' || l.autostart !== true) || !(thread.serverUserMessages ?? []).every((id) => sent.has(id))
}

/** Each repo's spellings, by its lower case, as the snapshot, the launches and the snoozes write it. */
function spellingsOf(keys: Iterable<string>): (subject: SubjectKey) => SubjectKey[] {
  const spellings = new Map<string, Set<string>>()
  for (const key of keys) {
    const repo = SUBJECT.exec(key)?.[2]
    if (repo === undefined) continue
    const held = spellings.get(repo.toLowerCase())
    if (held === undefined) spellings.set(repo.toLowerCase(), new Set([repo.toLowerCase(), repo]))
    else held.add(repo)
  }
  return (given) => {
    const names = new Set<SubjectKey>()
    for (const subject of [given, storyOfSubject(given), aliasSubject(storyOfSubject(given)) as SubjectKey]) {
      names.add(subject)
      const match = SUBJECT.exec(subject)
      if (match === null) continue
      const kinds = match[1] === 'pr' ? ['pr'] : ['story', 'epic']
      for (const repo of [match[2]!, ...(spellings.get(match[2]!.toLowerCase()) ?? [match[2]!.toLowerCase()])]) for (const kind of kinds) names.add(`${kind}:${repo}#${match[3]}` as SubjectKey)
    }
    return [...names]
  }
}

/** The PRs a thread's own automation records name: a wake's PR, a stopped watch, and the PR or PR subject of a recorded action. */
function recordedPrs(record: AutomationRecord): SubjectKey[] {
  const action = record.payload?.action
  const out: SubjectKey[] = []
  if (record.key?.startsWith('pr:') === true) out.push(record.key as SubjectKey)
  const watched = record.rule === 'stop-wakes' ? /^([^#:@]+\/[^#:@]+)#([1-9]\d*)/.exec(record.key ?? '') : null
  if (watched !== null) out.push(`pr:${watched[1]}#${watched[2]}`)
  if (action !== undefined && 'subject' in action && action.subject.startsWith('pr:')) out.push(action.subject)
  if (action !== undefined && 'pr' in action) out.push(`pr:${action.pr.repo}#${action.pr.number}`)
  return out
}

function groupBy<T extends { threadId: string }>(list: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const item of list) {
    const held = out.get(item.threadId)
    if (held === undefined) out.set(item.threadId, [item])
    else held.push(item)
  }
  return out
}

export function sweepCandidates(input: SweepInput): SweepCandidate[] {
  const both = (keys: Iterable<string>): Set<string> => new Set([...keys].flatMap((key) => [key.toLowerCase(), aliasSubject(key).toLowerCase()]))
  const open = both([...input.github.issues.filter((i) => i.state === 'open').map((i) => i.key), ...input.github.prs.map((p) => p.key)])
  const snoozed = both(input.snoozes.filter((s) => snoozedAt(s.until, input.now)).map((s) => s.subjectKey))
  const issues = new Map(input.github.issues.map((i) => [i.key.toLowerCase(), i]))
  // The issues an open PR names, by its closing list or its head branch.
  const named = both(input.github.prs.flatMap((p) => {
    const branch = storyNumberOfBranch(p.headRef)
    return [...p.closes, ...(branch === null ? [] : [`story:${p.repo}#${branch}`])]
  }))
  // A dropped record sent nothing, so it bars no second try; a pending one is the resend's.
  const swept = new Set(input.automation.filter((r) => r.rule === 'settle-closed' && r.status !== 'dropped').map((r) => r.threadId))
  const sent = new Set(input.automation.flatMap((r) => (r.messageId != null ? [r.messageId] : [])))
  const launches = groupBy(input.launches)
  const records = groupBy(input.automation)
  const spelled = spellingsOf([...input.github.issues.map((i) => i.key), ...input.github.prs.map((p) => p.key), ...input.launches.map((l) => l.subjectKey), ...input.snoozes.map((s) => s.subjectKey)])
  const out: SweepCandidate[] = []
  for (const thread of input.threads) {
    const subject = subjectOf(thread.threadId)
    const first = subject === null || !SUBJECT.test(subject) ? null : sweepRefOf(subject)
    if (subject === null || first === null || threadHeld(thread, input.now) || swept.has(thread.threadId)) continue
    const own = launches.get(thread.threadId) ?? []
    // A cleanup thread's work spans the stories it covers, which a hub record names only in its launch args, so it is never swept.
    if (own.length === 0 || own.some((l) => l.kind === 'cleanup') || input.adopted[thread.threadId] !== undefined) continue
    const quiet = thread.messages.length > 0 && [...thread.messages.map((m) => m.createdAt), ...thread.runs.map((r) => r.requestedAt)].every((at) => quietSince(at, input.now))
    // A launch autostart did not press is the owner's click, and a user message the server sent that docketship's records do not name is his too: a picker reply, for one.
    const picked = own.some((l) => l.autostart !== true) || !thread.serverUserMessages!.every((id) => sent.has(id))
    if (picked && !quiet) continue
    const touched = [
      subject,
      ...own.map((l) => l.subjectKey as SubjectKey),
      // Every link, T3's guess from the branch name and a dismissed stack link too: the owner may have pressed on that PR's row.
      ...thread.pullRequests.map((l): SubjectKey => `pr:${l.repo}#${l.number}`),
      ...(records.get(thread.threadId) ?? []).flatMap(recordedPrs),
    ]
    for (const key of [...touched]) {
      const issue = issues.get(key.toLowerCase())
      if (issue === undefined) continue
      touched.push(...(issue.closingPrs ?? []).map((p): SubjectKey => `pr:${p.repo}#${p.number}`), ...(issue.mergedPrs ?? []).map((n): SubjectKey => `pr:${issue.repo}#${n}`))
    }
    const check = (more: readonly SubjectKey[]): SubjectKey[] | null => {
      const names = [...new Set<SubjectKey>([...[...touched, ...more].flatMap(spelled), `hand:${thread.threadId}`])]
      const held = names.some((key) => {
        const lower = key.toLowerCase()
        if (open.has(lower) || snoozed.has(lower) || named.has(lower)) return true
        const row = input.rowOf(key)
        return row !== undefined && row.state.facts.kind !== 'closed' && carries(row, thread.threadId)
      })
      return held ? null : names
    }
    if (check([]) === null) continue
    const refs = new Map<string, SweepRef>()
    for (const key of [subject, ...touched]) {
      const ref = sweepRefOf(key)
      if (ref !== null && !refs.has(ref.subject.toLowerCase())) refs.set(ref.subject.toLowerCase(), ref)
    }
    out.push({ threadId: thread.threadId, subject, refs: [...refs.values()], check, quiet })
  }
  return out
}

/** The row log's `action` attempts of one subject, as far as this rule reads them. */
export interface SweepLogEntry {
  layer: string
  at?: string
  entry: Record<string, unknown>
}

const MACHINE_ACTORS: ReadonlySet<unknown> = new Set(['autostart', 'automation'])

/**
 * When a person last pressed, or may have pressed, an action on the subject: an actor that is not a machine, and at the cap the oldest kept action, since the dropped ones are no newer.
 * Null when no person can have. An unreadable time reads as never over.
 */
export function lastPersonPress(entries: readonly SweepLogEntry[], cap: number): number | null {
  const actions = entries.filter((e) => e.layer === 'action')
  const time = (e: SweepLogEntry): number => {
    const at = Date.parse(e.at ?? '')
    return Number.isNaN(at) ? Number.POSITIVE_INFINITY : at
  }
  const possible = actions.filter((e) => !MACHINE_ACTORS.has(e.entry.actor)).map(time)
  if (actions.length >= cap) possible.push(Math.min(...actions.map(time)))
  return possible.length === 0 ? null : Math.max(...possible)
}

/** The PR subjects a subject's row log says closed it: the `closes` list of each logged transition. */
export function carriedPrs(entries: readonly SweepLogEntry[]): SubjectKey[] {
  const out = new Set<SubjectKey>()
  for (const e of entries) {
    if (e.layer !== 'core') continue
    for (const side of [e.entry.before, e.entry.after]) {
      const closes = typeof side === 'object' && side !== null ? (side as { closes?: unknown }).closes : undefined
      if (Array.isArray(closes)) for (const name of closes) if (typeof name === 'string') out.add(`pr:${name}`)
    }
  }
  return [...out]
}
