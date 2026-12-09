import type { ProviderInstance } from '../config/config.js'
import { cellProblem } from './cell-problem.js'
import { CATEGORIES, LANES, type Lane, type ModelTable, type SelectedModel } from './types.js'

// docketship#2347: the setup page prefills the model table from the providers T3 reports. The lane names a preferred provider (the claude lane's `claudeAgent`, the openrouter lane's `opencode`); a host
// whose T3 reports neither gets the first provider it does report.
const PREFERRED: Record<Lane, string> = { claude: 'claudeAgent', openrouter: 'opencode' }

/** The first model of the lane's provider, with that model's default reasoning level; null when T3 reports no provider. */
function fallbackCell(providers: ProviderInstance[], lane: Lane): SelectedModel | null {
  const instance = providers.find((p) => p.instanceId === PREFERRED[lane]) ?? providers[0]
  const model = instance?.models[0]
  if (instance === undefined || model === undefined) return null
  const reasoning = model.reasoning
  const level = reasoning?.defaultLevel ?? reasoning?.levels[0]?.id
  return { instanceId: instance.instanceId, model: model.model, ...(reasoning === undefined || level === undefined ? {} : { options: [{ id: reasoning.optionId, value: level }] }) }
}

/**
 * `table` with each cell T3 does not list replaced by a model T3 does list; `changed` names each replaced cell as `tier/lane`, in tier then lane order. With no providers reported the table comes back as it was,
 * because there is nothing to prefill from (`cellProblem` passes every cell against an empty catalog, as a launch does).
 */
export function prefillTable(providers: ProviderInstance[], table: ModelTable): { table: ModelTable; changed: string[] } {
  const next = structuredClone(table)
  const changed: string[] = []
  for (const category of CATEGORIES) {
    for (const lane of LANES) {
      if (cellProblem(providers, next[category][lane]) === null) continue
      const cell = fallbackCell(providers, lane)
      if (cell === null) continue
      next[category][lane] = cell
      changed.push(`${category}/${lane}`)
    }
  }
  return { table: next, changed }
}
