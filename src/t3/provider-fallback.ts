import { validateModelSelection, type ProviderInstance } from '../config/config.js'
import type { SelectedModel } from '../model-select/index.js'
import { disabledProviderInstance, T3Error } from './errors.js'

interface FallbackInput {
  /** The enabled provider instances the bridge knows (T3's cache, else the config catalog), in the bridge's own instance ids. */
  providers: ProviderInstance[]
  /** The model the refused call asked for, as sent (a remote thread's instance id is already mapped). `model: ''` when the bridge does not know it. */
  selection: SelectedModel
  /** The instance T3 reported disabled for the project, in the same id space as `selection`. */
  rejected: string
  /** The repo-policy or config default model, in the bridge's instance ids; tried after the same model elsewhere. */
  defaults?: SelectedModel | undefined
  /** A remote environment's bridge-id to T3-id map; an instance with no entry keeps its id. */
  instanceMap?: Record<string, string> | undefined
}

/**
 * docketship#1004: the models to try, best first, when T3 refuses a launch or a follow-up because the chosen instance is disabled for
 * the project (T3 resolves that per project, so the provider cache cannot say which instance it is). T3's `claudeAgent_work` can be
 * disabled for one project while `claudeAgent` runs. The order:
 *   1. the same model on another instance, keeping its reasoning level when that instance lists it (else dropping the level);
 *   2. the default model, when its instance is not the refused one;
 *   3. the first model of every other instance.
 * Within each step an instance whose id shares the refused instance's driver prefix (`claudeAgent` for `claudeAgent_work`) comes first.
 * Every entry names a different instance and model once; the refused instance never appears.
 */
export function fallbackSelections({ providers, selection, rejected, defaults, instanceMap }: FallbackInput): SelectedModel[] {
  const family = rejected.split('_')[0]
  const target = (instanceId: string): string => instanceMap?.[instanceId] ?? instanceId
  const familyFirst = (a: ProviderInstance, b: ProviderInstance): number => Number(b.instanceId.split('_')[0] === family) - Number(a.instanceId.split('_')[0] === family)
  const others = providers.filter((p) => target(p.instanceId) !== rejected && target(p.instanceId) !== selection.instanceId).sort(familyFirst)
  const picks: SelectedModel[] = []
  const add = (candidate: SelectedModel): void => {
    if (!picks.some((p) => p.instanceId === candidate.instanceId && p.model === candidate.model)) picks.push(candidate)
  }
  for (const instance of others) {
    if (selection.model === '' || !instance.models.some((m) => m.model === selection.model)) continue
    if (validateModelSelection(providers, { instanceId: instance.instanceId, model: selection.model, options: selection.options }) === null) {
      add({ instanceId: target(instance.instanceId), model: selection.model, ...(selection.options === undefined ? {} : { options: selection.options }) })
    } else if (selection.options !== undefined && validateModelSelection(providers, { instanceId: instance.instanceId, model: selection.model }) === null) {
      add({ instanceId: target(instance.instanceId), model: selection.model })
    }
  }
  if (defaults !== undefined && target(defaults.instanceId) !== rejected && others.some((p) => p.instanceId === defaults.instanceId) && validateModelSelection(providers, defaults) === null) {
    add({ instanceId: target(defaults.instanceId), model: defaults.model, ...(defaults.options === undefined ? {} : { options: defaults.options }) })
  }
  for (const instance of others) {
    const first = instance.models[0]
    if (first !== undefined) add({ instanceId: target(instance.instanceId), model: first.model })
  }
  return picks
}

interface FallbackOutcome<T, M> {
  result: T
  /** The model the successful call carried: `first` when the first call worked, else the alternative that did. */
  used: M | undefined
  /** The instance T3 refused, or null when the first call worked. */
  rejected: string | null
}

/**
 * docketship#1004: runs `attempt(first)`; when T3 refuses it because the instance is disabled for the project, runs `attempt` on each of
 * `alternatives(rejected)` in turn until one is accepted. A refusal about anything else, and a failure that is not a T3 rejection,
 * propagates at once. With no alternative accepted the original refusal propagates; a failure that is not a T3 rejection propagates at once. The caller reuses its command and message
 * ids across attempts: T3 checks instance enablement before it records a command, so a refused command leaves no receipt.
 */
export async function retryOnDisabledInstance<T, M>(
  attempt: (model: M | undefined) => Promise<T>,
  first: M | undefined,
  alternatives: (rejected: string) => M[] | Promise<M[]>,
): Promise<FallbackOutcome<T, M>> {
  const disabled = (error: unknown): string | null => (error instanceof T3Error && error.outcome === 'rejected' ? disabledProviderInstance(error.message) : null)
  try {
    return { result: await attempt(first), used: first, rejected: null }
  } catch (error) {
    const rejected = disabled(error)
    if (rejected === null) throw error
    for (const next of await alternatives(rejected)) {
      try {
        return { result: await attempt(next), used: next, rejected }
      } catch (retryError) {
        // An alternative T3 refuses for any reason (the instance is disabled too, or unknown to that environment) leaves the next one to try.
        if (!(retryError instanceof T3Error) || retryError.outcome !== 'rejected') throw retryError
      }
    }
    throw error
  }
}
