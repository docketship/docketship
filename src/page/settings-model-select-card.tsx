import type { ProviderInstance } from '../config/config.js'
import { type Category, type SelectedModel } from '../model-select/types.js'


export interface CellDraft {
  instanceId: string
  model: string
  /** '' sends no reasoning option. */
  level: string
  optionId: string
}

type CatalogModel = ProviderInstance['models'][number]

export const catalogModel = (providers: ProviderInstance[], instanceId: string, model: string): CatalogModel | undefined =>
  providers.find((p) => p.instanceId === instanceId)?.models.find((m) => m.model === model)

const defaultLevel = (m: CatalogModel | undefined): string => m?.reasoning?.defaultLevel ?? m?.reasoning?.levels[0]?.id ?? ''

// The catalog names the option key a level travels under (`effort`, `variant`); a cell T3 does not list keeps the key it was saved with.
export const toDraft = (providers: ProviderInstance[], cell: SelectedModel): CellDraft => ({
  instanceId: cell.instanceId,
  model: cell.model,
  level: String(cell.options?.[0]?.value ?? ''),
  optionId: catalogModel(providers, cell.instanceId, cell.model)?.reasoning?.optionId ?? cell.options?.[0]?.id ?? '',
})

export const draftFor = (instanceId: string, m: CatalogModel | undefined, model: string): CellDraft => ({
  instanceId,
  model,
  level: defaultLevel(m),
  optionId: m?.reasoning?.optionId ?? '',
})

export const fromDraft = (d: CellDraft): SelectedModel => ({
  instanceId: d.instanceId.trim(),
  model: d.model.trim(),
  ...(d.level.trim() === '' || d.optionId === '' ? {} : { options: [{ id: d.optionId, value: d.level.trim() }] }),
})

export const NOT_IN_T3 = ' (not in T3)'

/** docketship#5100: the row names on the card, so `daily-coding` reads as a person would say it. */
export const ROW_LABELS: Record<Category, string> = {
  menial: 'Menial',
  'daily-coding': 'Daily (coding)',
  'daily-general': 'Daily (general)',
  deep: 'Deep',
}


