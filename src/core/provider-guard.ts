// docketship#1076: the budget, the ask gate and the stop cap for a thread whose provider has no hooks.
// docketship#1097: the turn budget and its count come from the story's budget in the shared store (`src/budget/story-budget.ts`), not from a constant or this thread's runs.
// A Claude thread meets them in `src/hooks/*` (ask-gate, goal-stop-cap); a thread on a provider with no Stop hook never runs those, so the bridge applies them from the thread's facts.
// Pure: it decides, and the runtime sends the turn or settles the thread.

import { createHash } from 'node:crypto'
import { storyOfSubject } from './attempt-launch.js'
import { evaluateAskGate } from './ask-gate.js'
import type { ProviderProfile } from './provider-profile.js'
import { isSettledRun, type AutomationAction, type AutomationRecord, type IssueFacts, type LaunchRecord, type SubjectKey, type ThreadFacts } from './model.js'
import { newestAssistantMessage, newestMessage, openSubagents } from './work.js'

/** Goal rejections already seen in this turn before the Stop that the cap allows; `src/hooks/goal-stop-cap.ts` applies it to a Claude thread. */
export const REJECTION_CAP = 2

/** A story's turns in its current budget window and the window's turn limit. */
export interface StoryTurns {
  turns: number
  budget: number
}

export interface GuardInput {
  bound: ReadonlyMap<SubjectKey, readonly ThreadFacts[]>
  allThreads: ReadonlyMap<string, ThreadFacts>
  launches: readonly LaunchRecord[]
  automation: readonly AutomationRecord[]
  issues: readonly IssueFacts[]
  /** docketship#1097: each story's turn count and turn budget as the shared store holds them (`reqts/story-budget.md`); a story with no entry could not be read, and the guard leaves its threads alone. */
  storyTurns?: ReadonlyMap<SubjectKey, StoryTurns> | undefined
  providers?: ReadonlyMap<string, ProviderProfile> | undefined
}

/** The turns the bridge sends a thread on its own (a wake, a nudge, a `/goal`); each one plays the part of a Stop-hook rejection. */
const BRIDGE_TURNS: ReadonlySet<string> = new Set(['nudge', 'goal', 'wake'])
const ms = (iso: string): number => {
  const v = Date.parse(iso)
  return Number.isNaN(v) ? 0 : v
}
const recorded = (r: AutomationRecord): boolean => r.status !== 'dropped'

/** The story a thread works, or null: the subject it is bound to, else its launch's. An attempt's subject reads as its story (docketship#4101). */
function storyOf(thread: ThreadFacts, input: Pick<GuardInput, 'bound' | 'launches'>): SubjectKey | null {
  for (const [subject, threads] of input.bound) if (storyOfSubject(subject).startsWith('story:') && threads.some((t) => t.threadId === thread.threadId)) return storyOfSubject(subject)
  const launch = input.launches.find((l) => l.threadId === thread.threadId && storyOfSubject(l.subjectKey).startsWith('story:'))
  return launch === undefined ? null : storyOfSubject(launch.subjectKey)
}

const idle = (thread: ThreadFacts): boolean =>
  thread.runs.length > 0 && thread.runs.every((r) => isSettledRun(r.status)) && thread.openTool == null && thread.openUserInput === null && openSubagents(thread).length === 0 && !thread.messages.some((m) => m.streaming)

/** Bridge turns sent to `thread` since the newest message a person wrote, which resets the count as it does for the nudge cap. */
function bridgeTurnsSince(thread: ThreadFacts, records: readonly AutomationRecord[]): number {
  const own = new Set(records.flatMap((r) => (r.threadId === thread.threadId && r.messageId != null ? [r.messageId] : [])))
  const person = thread.messages.filter((m) => m.role === 'user' && m.createdBy !== 'docketship' && !own.has(m.id)).reduce<number>((at, m) => Math.max(at, ms(m.createdAt)), 0)
  return records.filter((r) => r.threadId === thread.threadId && BRIDGE_TURNS.has(r.rule) && recorded(r) && ms(r.at) > person).length
}

/** The ask gate's verdict on a question the thread has open: a denial text, or null. */
function askDenial(thread: ThreadFacts, records: readonly AutomationRecord[]): { text: string; key: string } | null {
  const question = thread.openUserInput
  if (question === null) return null
  const prior = records.filter((r) => r.threadId === thread.threadId && r.rule === 'guard-ask' && recorded(r))
  if (prior.some((r) => r.status === 'pending')) return null
  const decision = evaluateAskGate({
    questions: [{ question }],
    visibleText: newestAssistantMessage(thread, false)?.text ?? '',
    hasPolicyMergeTrue: false,
    mergeVerdict: null,
    priorDenials: prior.length,
  })
  if (decision.kind !== 'deny') return null
  // The turn the bridge sent last is its own denial; the thread has not asked again until a newer message exists.
  const newest = newestMessage(thread)
  if (newest !== null && prior.some((r) => r.messageId === newest.id)) return null
  return { text: `The bridge's ask gate denied your open question. ${decision.reason} Ask again with the fix, or decide it yourself under the tier rules.`, key: createHash('sha256').update(question).digest('hex').slice(0, 12) }
}

export interface GuardTarget {
  thread: ThreadFacts
  profile: ProviderProfile
  subject: SubjectKey
  issue: IssueFacts
}

/** The threads the guard covers: a live top-level thread with no Stop hook, on a story whose issue is open. */
export function guardTargets(input: Pick<GuardInput, 'bound' | 'allThreads' | 'launches' | 'issues' | 'providers'>): GuardTarget[] {
  const out: GuardTarget[] = []
  if (input.providers === undefined) return out
  for (const thread of input.allThreads.values()) {
    const profile = input.providers.get(thread.threadId)
    if (profile === undefined || profile.stopHook) continue
    if (thread.relationshipToParent === 'subagent' || thread.parentThreadId !== null) continue
    if (thread.settledAt !== null || thread.archivedAt !== null || thread.deletedAt !== null) continue
    const subject = storyOf(thread, input)
    if (subject === null) continue
    const issue = input.issues.find((i) => i.key === subject && i.state === 'open')
    if (issue !== undefined) out.push({ thread, profile, subject, issue })
  }
  return out
}

/** The guard actions due now, one per thread at most, for every thread whose provider has no Stop hook. */
export function guardActions(input: GuardInput): AutomationAction[] {
  const out: AutomationAction[] = []
  for (const { thread, profile, subject, issue } of guardTargets(input)) {
    const settled = input.automation.some((r) => r.threadId === thread.threadId && r.rule === 'settle-guard' && recorded(r))
    const story = input.storyTurns?.get(subject)
    if (!settled && story !== undefined && story.turns >= story.budget) {
      out.push({ rule: 'settle-guard', threadId: thread.threadId, subject, guard: 'budget', reason: `turn budget ${story.budget} reached after ${story.turns} turns` })
      continue
    }
    const status = issue.marker?.status
    const turns = bridgeTurnsSince(thread, input.automation)
    if (!settled && (status === 'blocked' || status === 'needs-input') && idle(thread) && turns >= REJECTION_CAP) {
      out.push({ rule: 'settle-guard', threadId: thread.threadId, subject, guard: 'stop-cap', reason: `story is ${status} and the bridge re-prompted the thread ${turns} times` })
      continue
    }
    if (!profile.askTool) continue
    const denial = askDenial(thread, input.automation)
    if (denial !== null) out.push({ rule: 'guard-ask', threadId: thread.threadId, subject, text: denial.text, key: denial.key })
  }
  return out
}
