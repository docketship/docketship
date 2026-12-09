import { ThreadSchema, type AgentLinkThread } from '@docketship/contracts'
import { z } from 'zod'
import type { ThreadFacts } from '../../../src/core/model.js'

/** The thread fields `ThreadFacts` does not carry; read from `payload_json` of the threads table. */
export interface ThreadDescriptor {
  title: string | null
  projectId: string | null
  worktreePath: string | null
  modelSelection: unknown
}

/** T3 stores a model's options as `[{id, value}]`; the link carries them as a record. */
const StoredModel = z.object({
  instanceId: z.string().min(1),
  model: z.string().min(1),
  options: z.array(z.object({ id: z.string(), value: z.union([z.string(), z.boolean()]) })).optional(),
})

function modelOf(raw: unknown): AgentLinkThread['modelSelection'] {
  const parsed = StoredModel.safeParse(typeof raw === 'string' ? safeJson(raw) : raw)
  if (!parsed.success) return null
  const { instanceId, model, options } = parsed.data
  return { instanceId, model, ...(options === undefined ? {} : { options: Object.fromEntries(options.map((o) => [o.id, o.value])) }) }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** The one place a `ThreadFacts` becomes the contract's `ThreadSchema` shape. Returns null when the result fails the schema (a missing timestamp, for one). */
export function mapThread(facts: ThreadFacts, descriptor: ThreadDescriptor | undefined, scheduledTasks: AgentLinkThread['scheduledTasks'] | undefined, pendingRequest?: boolean, pendingBackgroundTasks?: number): AgentLinkThread | null {
  const candidate: AgentLinkThread = {
    threadId: facts.threadId,
    title: descriptor?.title ?? '',
    projectId: descriptor?.projectId ?? null,
    createdAt: facts.createdAt,
    updatedAt: facts.updatedAt,
    settledAt: facts.settledAt,
    archivedAt: facts.archivedAt,
    deletedAt: facts.deletedAt,
    branch: facts.branch,
    worktreePath: descriptor?.worktreePath ?? null,
    parentThreadId: facts.parentThreadId,
    runs: facts.runs.map((r) => ({ status: r.status, ordinal: r.ordinal, requestedAt: r.requestedAt, runId: r.runId, ...(r.error === undefined ? {} : { error: r.error }) })),
    messages: facts.messages.map((m) => ({ id: m.id, role: m.role, createdAt: m.createdAt, text: m.text, streaming: m.streaming, createdBy: m.createdBy })),
    openUserInput: facts.openUserInput === null ? null : { text: facts.openUserInput, askedAt: facts.updatedAt, ...(facts.openQuestions === undefined ? {} : { questions: facts.openQuestions }) },
    subagents: facts.subagents.map((s) => ({ status: s.status, childThreadId: s.childThreadId })),
    ...(scheduledTasks === undefined ? {} : { scheduledTasks }),
    modelSelection: modelOf(descriptor?.modelSelection),
    lastVisitedAt: facts.lastVisitedAt,
    relationshipToParent: facts.relationshipToParent,
    pullRequests: facts.pullRequests.map((link) => ({ repo: link.repo, number: link.number, source: link.source })),
    // The optional `ThreadFacts` fields stay out of the frame when the source left them out, so an unchanged thread keeps its digest.
    // docketship#3231: the two T3 flags that stop an explicit settle go out only while set.
    ...(facts.pinnedAt == null ? {} : { pinnedAt: facts.pinnedAt }),
    ...(facts.autoSettleDisabledAt == null ? {} : { autoSettleDisabledAt: facts.autoSettleDisabledAt }),
    // docketship#5286: the closed-subject sweep reads both.
    ...(facts.ownerTyped === undefined ? {} : { ownerTyped: facts.ownerTyped }),
    ...(facts.serverUserMessages === undefined ? {} : { serverUserMessages: facts.serverUserMessages }),
    ...(facts.openedAt === undefined ? {} : { openedAt: facts.openedAt }),
    ...(facts.snoozedUntil == null ? {} : { snoozedUntil: facts.snoozedUntil }),
    // docketship#2958: left out unless the thread holds a typed ask, so the other threads keep their digest.
    ...(facts.openAsk === undefined || facts.openAsk === null ? {} : { openAsk: facts.openAsk }),
    ...(facts.cancelledUserInput === undefined ? {} : { cancelledUserInput: facts.cancelledUserInput }),
    ...(facts.openTool === undefined ? {} : { openTool: facts.openTool }),
    ...(pendingBackgroundTasks !== undefined && pendingBackgroundTasks > 0 ? { pendingBackgroundTasks } : {}),
    ...(facts.latestItemAt === undefined ? {} : { latestItemAt: facts.latestItemAt }),
    ...(facts.goalLineSeen === undefined ? {} : { goalLineSeen: facts.goalLineSeen }),
    ...(facts.missingWorktree === undefined ? {} : { missingWorktree: facts.missingWorktree }),
    // #2256: absent when the agent could not read T3's runtime requests, so the hub reads the thread as holding one.
    ...(pendingRequest === undefined ? {} : { pendingRequest }),
  }
  const checked = ThreadSchema.safeParse(candidate)
  return checked.success ? checked.data : null
}
