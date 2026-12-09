import type { ProviderInstance } from '../config/config.js'
import { ANY_ACCOUNT } from './lane.js'
import type { SelectedModel } from './types.js'

const FALLBACK = 'so autostart launches the repo-policy model instead'

/**
 * Why a launch would refuse this autostart cell, in words for the Settings card; `null` when T3's catalog lists it.
 * The same checks as `validateModelSelection` (`config.ts`), which `start.ts` runs at launch. An empty catalog passes everything, as there.
 */
export function cellProblem(providers: ProviderInstance[], cell: SelectedModel): string | null {
  if (providers.length === 0) return null
  const instance = providers.find((p) => p.instanceId === cell.instanceId)
  if (instance === undefined && cell.instanceId === ANY_ACCOUNT) {
    // The catalog offers the entry only while a claude-swap account maps to a ready instance (`withAnyAccount`); a launch with none keeps `any-account`, which T3 refuses.
    return `Any Claude subscription is not offered: no claude-swap account maps to a ready T3 instance, ${FALLBACK}. Map each account email to its instance in modelSelect.accounts, or pick a provider.`
  }
  if (instance === undefined) {
    return `T3 has no ready provider "${cell.instanceId}" (ready: ${providers.map((p) => p.label).join(', ')}), ${FALLBACK}. Pick a provider.`
  }
  const model = instance.models.find((m) => m.model === cell.model)
  if (model === undefined) {
    return `T3’s ${instance.label} provider does not list ${cell.model}, ${FALLBACK}. Add the model to ${instance.label} in T3, or pick a listed model.`
  }
  const reasoning = model.reasoning
  if (reasoning === undefined || reasoning.levels.length === 0) return null
  const level = cell.options?.find((o) => o.id === reasoning.optionId)
  if (level === undefined || reasoning.levels.some((l) => l.id === level.value)) return null
  return `${model.label} has no reasoning level "${String(level.value)}" (levels: ${reasoning.levels.map((l) => l.id).join(', ')}), ${FALLBACK}.`
}
