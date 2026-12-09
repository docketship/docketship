import { validateModelSelection, type ProviderInstance } from '../config/config.js'
import { subjectOf } from '../core/work.js'
import { selectionLine, type Selection } from '../model-select/index.js'
import { DEFAULT_TABLE } from '../model-select/table.js'
import { CATEGORIES, LANES, TIERS, type ModelTable, type Tier } from '../model-select/types.js'
import { tierOfCategory } from '../model-select/kind.js'
import type { T3Client } from '../t3/client.js'
import { fallbackSelections, retryOnDisabledInstance } from '../t3/provider-fallback.js'
import type { DispatchMessageInput } from '../t3/rpc.js'

import { errorMessage } from '../util/errors.js'
/**
 * #813: the model a follow-up message to an existing thread runs with; undefined leaves the key off the wire so the thread keeps its launch model.
 * #835: `sent` records the pick as the model the bridge sent; the caller calls it once the dispatch has resolved, so a failed send records nothing.
 */
export interface FollowUpModel {
  (threadId: string): Promise<FollowUpPick | undefined>
  /** docketship#1004: the picks to resend with, best first, when T3 refuses the follow-up because the instance is disabled for the project. Absent: that refusal propagates. */
  fallback?: FollowUpFallback
}

/** `wanted` is the model the refused send carried, when it carried one; else the thread's own model is the starting point. An empty list means no other instance is available. */
type FollowUpFallback = (threadId: string, rejected: string, wanted?: ModelRef) => Promise<FollowUpPick[]>

interface FollowUpPick {
  modelSelection: NonNullable<Selection['modelSelection']>
  sent(): void
}

/** #835: a provider instance, model and options (reasoning level), as T3 and the wire name them. */
export interface ModelRef {
  instanceId: string
  model: string
  options?: { id: string; value: string | boolean }[]
}

/**
 * #835: sends `input` with the follow-up pick's `modelSelection` (the key stays off the wire when there is none), then records the pick.
 * docketship#1004: T3 refuses a send to a thread whose provider instance is disabled for the project. The same message (same command and
 * message ids; a refused command left no receipt) goes out again on each fallback pick in turn, so the thread moves to the best available
 * instance instead of the continuation being dropped. The last refusal propagates when no pick is available or every pick is refused.
 */
export async function dispatchWithFollowUp(t3: Pick<T3Client, 'dispatchMessage'>, followUpModel: FollowUpModel | undefined, input: Omit<DispatchMessageInput, 'modelSelection'>): Promise<{ sequence: number }> {
  const pick = await followUpModel?.(input.threadId)
  const { result, used } = await retryOnDisabledInstance<{ sequence: number }, FollowUpPick>(
    (sending) => t3.dispatchMessage({ ...input, ...(sending === undefined ? {} : { modelSelection: sending.modelSelection }) }),
    pick,
    (rejected) => followUpModel?.fallback?.(input.threadId, rejected, pick?.modelSelection) ?? [],
  )
  used?.sent()
  return result
}

/** The options as a sorted list of `id=value`, so two lists with the same entries in another order, or a missing list and an empty one, compare equal. */
function optionKeys(model: ModelRef): string[] {
  return (model.options ?? []).map((o) => `${o.id}=${JSON.stringify(o.value)}`).sort()
}

function sameModel(a: ModelRef, b: ModelRef): boolean {
  const left = optionKeys(a)
  const right = optionKeys(b)
  return a.instanceId === b.instanceId && a.model === b.model && left.length === right.length && left.every((key, i) => key === right[i])
}

function describeModel(model: ModelRef): string {
  const options = optionKeys(model)
  return `${model.model} on ${model.instanceId}${options.length === 0 ? '' : ` (${options.join(', ')})`}`
}

/**
 * #1247: the tier a thread's current model belongs to: the cell of `table` that matches instance, model and options, else the highest tier
 * whose cell names the same instance and model (a model ref with no options matches by name). Undefined when no cell names the model.
 */
function tierOfModel(table: ModelTable, model: ModelRef): Tier | undefined {
  const cells = CATEGORIES.flatMap((category) => LANES.map((lane) => ({ tier: tierOfCategory(category), cell: table[category][lane] })))
  const named = cells.filter(({ cell }) => cell.instanceId === model.instanceId && cell.model === model.model)
  const exact = named.find(({ cell }) => sameModel(cell, model))
  if (exact !== undefined) return exact.tier
  return named.map(({ tier }) => tier).sort((a, b) => TIERS.indexOf(b) - TIERS.indexOf(a))[0]
}

export interface FollowUpModelDeps {
  /** #1247: the tier table `currentModel` is placed in; default is the built-in table. */
  table?(): ModelTable
  /** The same selector an autostarted Start runs (`StarterDeps.modelSelect`). */
  modelSelect(input: { repo: string; number: number; title: string }): Promise<Selection>
  /** The provider catalog a pick must appear in. */
  providers(): ProviderInstance[]
  /** The remote environment's `instanceMap` for the T3 that lists `threadId`; undefined for a local thread or a remote without a map. */
  instanceMapOf(threadId: string): Record<string, string> | undefined
  /** #835: the model the bridge last sent `threadId` (its launch request or its latest follow-up pick), as sent: a remote thread's instance id is already mapped. Undefined when the bridge sent none on record. */
  sentModel(threadId: string): ModelRef | undefined
  /** #835: writes `model` as the model the bridge last sent `threadId`; called once the dispatch carrying it has resolved. */
  recordSentModel(threadId: string, model: ModelRef): void
  /** #835: the instance, model and options the thread runs on in T3 now, in the same id space as `sentModel`; undefined when T3 reports none. Throws when T3 cannot be read. */
  currentModel(threadId: string): Promise<ModelRef | undefined>
  warn(message: string): void
  info(message: string): void
  /** How long the selector may run before the thread keeps its model. Default 8000 (Reply's own timeout is 30 s). */
  deadlineMs?: number
}

const DEFAULT_DEADLINE_MS = 8_000

class SelectorDeadline extends Error {}

const SUBJECT = /^(?:story|pr):([^/\s]+\/[^#\s]+)#(\d+)$/

function errorText(error: unknown): string {
  return errorMessage(error)
}

/**
 * #813: runs the model selector for the story or PR a `dk.` thread id names, so a follow-up (Reply, Answer, ending nudge, wake, /goal)
 * carries today's pick instead of the launch model. Any failure returns undefined and logs one warn line naming the thread; a selector
 * failure never blocks the send.
 *
 * #835: the bridge overrides only a model it set itself. A thread that runs a different model than the one the bridge last sent it (the owner
 * picked one in T3's composer), or one with no bridge-sent model on record, keeps its model and the selector does not run.
 */
export function createFollowUpModel(deps: FollowUpModelDeps): FollowUpModel {
  /** The pick for a model already in T3's instance id space. The record waits for `sent()`: a send that fails leaves the thread on its old model, and a record written before it would make that model look hand-picked from then on. */
  const pickFor = (threadId: string, sending: ModelRef, onSent?: () => void): FollowUpPick => {
    const ref: ModelRef = { instanceId: sending.instanceId, model: sending.model, ...(sending.options === undefined ? {} : { options: sending.options }) }
    return {
      modelSelection: sending,
      sent: () => {
        try {
          deps.recordSentModel(threadId, ref)
        } catch (error) {
          deps.warn(`follow-up model ${threadId}: could not record the model sent, the thread keeps its model from the next follow-up: ${errorText(error)}`)
        }
        onSent?.()
      },
    }
  }
  const pickModel: FollowUpModel = async (threadId) => {
    const subject = subjectOf(threadId)
    const match = subject === null ? null : SUBJECT.exec(subject)
    if (subject === null || match === null || match[1] === undefined || match[2] === undefined) return undefined
    const keeps = async (): Promise<boolean> => {
      const sent = deps.sentModel(threadId)
      if (sent === undefined) {
        deps.info(`follow-up model ${threadId}: the bridge has no record of a model it sent, thread keeps its model`)
        return true
      }
      const current = await deps.currentModel(threadId)
      if (current === undefined) {
        deps.info(`follow-up model ${threadId}: T3 reports no model for the thread, thread keeps its model`)
        return true
      }
      if (sameModel(current, sent)) return false
      deps.info(`follow-up model ${threadId}: thread runs ${describeModel(current)}, the bridge last sent ${describeModel(sent)}, thread keeps its model`)
      return true
    }
    let ceiling: Tier | undefined
    try {
      if (await keeps()) return undefined
      // #1247: a follow-up never moves a thread to a higher tier than the one it runs; a model that maps to no tier keeps its model.
      const current = await deps.currentModel(threadId)
      // `current` is in the remote environment's instance id space; the table names bridge instance ids.
      const map = deps.instanceMapOf(threadId)
      const bridgeId = current === undefined || map === undefined ? current?.instanceId : (Object.entries(map).find(([, remote]) => remote === current.instanceId)?.[0] ?? current.instanceId)
      ceiling = current === undefined || bridgeId === undefined ? undefined : tierOfModel(deps.table?.() ?? DEFAULT_TABLE, { ...current, instanceId: bridgeId })
      if (ceiling === undefined) {
        deps.info(`follow-up model ${threadId}: the thread's model maps to no tier, thread keeps its model`)
        return undefined
      }
    } catch (error) {
      deps.warn(`follow-up model ${threadId}: could not read the thread model, thread keeps its model: ${errorText(error)}`)
      return undefined
    }
    const deadlineMs = deps.deadlineMs ?? DEFAULT_DEADLINE_MS
    let timer: NodeJS.Timeout | undefined
    try {
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SelectorDeadline()), deadlineMs)
      })
      const picked = await Promise.race([deps.modelSelect({ repo: match[1], number: Number(match[2]), title: subject }), expired])
      deps.info(selectionLine(threadId, picked))
      if (TIERS.indexOf(picked.tier) > TIERS.indexOf(ceiling)) {
        deps.info(`follow-up model ${threadId}: pick is tier ${picked.tier}, above the thread's tier ${ceiling}, thread keeps its model`)
        return undefined
      }
      const problem = validateModelSelection(deps.providers(), picked.modelSelection)
      if (problem !== null) {
        deps.warn(`follow-up model ${threadId}: pick ${picked.modelSelection.model} not sent: ${problem}`)
        return undefined
      }
      const map = deps.instanceMapOf(threadId)
      const { instanceId } = picked.modelSelection
      const sending = map === undefined ? picked.modelSelection : { ...picked.modelSelection, instanceId: map[instanceId] ?? instanceId }
      return pickFor(threadId, sending)
    } catch (error) {
      if (error instanceof SelectorDeadline) {
        deps.warn(`follow-up model ${threadId}: selector took over ${deadlineMs / 1000} s, thread keeps its model`)
        return undefined
      }
      deps.warn(`follow-up model ${threadId}: selector failed, thread keeps its model: ${errorText(error)}`)
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }
  // docketship#1004: T3 refused a send because the thread's instance is disabled for the project. The bridge cannot tell which instance that is from its cache
  // (T3 resolves it per project), so the refusal names it. The thread's own model (T3's row, else the bridge's record) is what a replacement should match.
  const fallback: FollowUpFallback = async (threadId, rejected, wanted) => {
    let base = wanted
    if (base === undefined) {
      try {
        base = (await deps.currentModel(threadId)) ?? deps.sentModel(threadId)
      } catch (error) {
        deps.warn(`follow-up model ${threadId}: could not read the thread model for a fallback: ${errorText(error)}`)
        base = deps.sentModel(threadId)
      }
    }
    const picks = fallbackSelections({ providers: deps.providers(), selection: base ?? { instanceId: rejected, model: '' }, rejected, instanceMap: deps.instanceMapOf(threadId) })
    return picks.map((sending) =>
      pickFor(threadId, sending, () => deps.warn(`follow-up model ${threadId}: T3 reports provider instance ${JSON.stringify(rejected)} disabled for the project; sent on ${sending.model} on ${JSON.stringify(sending.instanceId)} instead`)),
    )
  }
  return Object.assign(pickModel, { fallback })
}
