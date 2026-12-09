// docketship#2231: the hub's source for `HubOptions.followUpModel` (#2236): the bridge's `createFollowUpModel` with the hub's reads. The thread's current model is the one its agent
// reported; the model last sent is the hub-owned `sentModels` record (written by the launch verbs). The pick is judged as the bridge judges it: a thread the owner moved to another model
// keeps it, a pick above the thread's tier is dropped, and a pick the catalog does not list is not sent.
import type { ModelSelectionSchema } from '@docketship/contracts'
import { z } from 'zod'
import type { StateStore } from '../../../src/state/state-store.ts'
import { createFollowUpModel, type ModelRef } from '../../../src/launch/follow-up-model.ts'
import type { SelectedModel } from '../../../src/model-select/types.ts'
import type { ThreadsPort } from './agent-link.ts'
import { selectedOf, wireOf, type LaunchOptions, type SentModels } from './row-launch-verbs.ts'

type WireModel = z.infer<typeof ModelSelectionSchema>

const SENT_MODEL_SET = 'sent-model'

/** The in-memory `sentModels`; `serve.ts` passes one backed by the hub's store. */
export const memorySentModels = (): SentModels => {
  const held = new Map<string, SelectedModel>()
  return { get: (threadId) => held.get(threadId), set: (threadId, model) => void held.set(threadId, model) }
}

const refOf = (model: SelectedModel): ModelRef => ({ instanceId: model.instanceId, model: model.model, ...(model.options === undefined ? {} : { options: model.options }) })

/**
 * The follow-up selector, or undefined when the hub has no model selector (a thread then keeps its model). The pick is recorded as sent when the caller calls `sent` after the agent accepts the message (#2472): a failed
 * send records nothing, since a record naming a model the thread never ran makes the thread read as hand-picked from then on.
 */
export function createHubFollowUpModel(deps: { options: LaunchOptions; sentModels: SentModels; link: Pick<ThreadsPort, 'get'>; warn: (message: string) => void }): ((threadId: string) => Promise<{ modelSelection: WireModel; sent(): void } | undefined>) | undefined {
  const { options } = deps
  if (options.modelSelect === undefined) return undefined
  const modelSelect = options.modelSelect
  const selector = createFollowUpModel({
    modelSelect,
    providers: () => options.config.providers,
    instanceMapOf: () => undefined,
    sentModel: (threadId) => {
      const sent = deps.sentModels.get(threadId)
      return sent === undefined ? undefined : refOf(sent)
    },
    recordSentModel: (threadId, model) => deps.sentModels.set(threadId, { instanceId: model.instanceId, model: model.model, ...(model.options === undefined ? {} : { options: model.options }) }),
    currentModel: async (threadId) => {
      const held = await deps.link.get(threadId)
      return held?.modelSelection == null ? undefined : refOf(selectedOf(held.modelSelection))
    },
    warn: deps.warn,
    info: () => undefined,
  })
  return async (threadId) => {
    const pick = await selector(threadId)
    if (pick === undefined) return undefined
    return { modelSelection: wireOf(pick.modelSelection), sent: () => pick.sent() }
  }
}

/** docketship#2867: the sent-model set of a hub that listened before its store answered. A model recorded meanwhile is held, and `get` reads it; once `loaded` settles, each held model goes into the loaded set (and its store). A load that fails leaves the held models alone. */
export function pendingSentModels(loaded: Promise<SentModels>): SentModels {
  const held = new Map<string, SelectedModel>()
  let ready: SentModels | undefined
  loaded.then((models) => {
    ready = models
    for (const [threadId, model] of held) models.set(threadId, model)
  }, () => undefined)
  return {
    get: (threadId) => held.get(threadId) ?? ready?.get(threadId),
    set: (threadId, model) => {
      held.set(threadId, model)
      ready?.set(threadId, model)
    },
  }
}

/** The hub-owned record set of the model sent to each thread, in the hub's own (prefixed) store. Loaded once; a write goes to the map at once and to the store behind it, and a failed write warns. */
export async function createStoreSentModels(store: Pick<StateStore, 'getAllRecords' | 'putRecords'>, warn: (message: string) => void): Promise<SentModels> {
  const held = new Map<string, SelectedModel>()
  const SetSchema = z.object({ instanceId: z.string().min(1), model: z.string().min(1), options: z.array(z.object({ id: z.string(), value: z.union([z.string(), z.boolean()]) })).optional() })
  try {
    for (const [threadId, value] of Object.entries(await store.getAllRecords(SENT_MODEL_SET))) {
      const parsed = SetSchema.safeParse(value)
      if (parsed.success) held.set(threadId, parsed.data)
    }
  } catch (error) {
    warn(`hub: the sent-model set was not read, follow-ups keep their threads' models until a launch records one: ${error instanceof Error ? error.message : String(error)}`)
  }
  return {
    get: (threadId) => held.get(threadId),
    set: (threadId, model) => {
      held.set(threadId, model)
      store.putRecords(SENT_MODEL_SET, { [threadId]: model }).catch((error: unknown) => warn(`hub: the model sent to ${threadId} was not stored: ${error instanceof Error ? error.message : String(error)}`))
    },
  }
}
