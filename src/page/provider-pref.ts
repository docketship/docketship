import type { EnvironmentOption } from './environment-pref.js'
import { type Category } from '../model-select/types.js'
import type { Storage } from './project-select.js'

/**
 * No zod or node imports here (same constraint as `grid.ts`/`view-pref.ts`:
 * `src/page/main.tsx` bundles this module for the browser).
 *
 * Shapes here mirror `GET /api/limits/providers`'s response (`src/app/rows-routes.ts`,
 * `src/config/config.ts`'s `RUNTIME_MODES`/`ProviderInstance`) without importing
 * `zod` or the server config module.
 */

/** #804: a model's reasoning levels in T3 cache order (mirrors `config.ts`'s `ReasoningSchema`). */
interface Reasoning {
  optionId: string
  levels: { id: string; label: string }[]
  defaultLevel?: string
}

interface ProviderModel {
  model: string
  label: string
  reasoning?: Reasoning
}

export interface ProviderInstance {
  instanceId: string
  label: string
  models: ProviderModel[]
}

export type RuntimeMode = 'approval-required' | 'auto-accept-edits' | 'auto' | 'full-access'

export interface ModelSelection {
  instanceId: string
  model: string
  /** #804: the chosen reasoning level as `[{ id: reasoning.optionId, value: levelId }]`. */
  options?: { id: string; value: string | boolean }[]
}

/** #804: `GET /api/limits/providers`'s `auto`: the claude-swap threshold and the tier table Auto picks from (the table's cells are `ModelSelection`s). */
export interface AutoTable {
  threshold: number
  table: Record<Category, Record<'claude' | 'openrouter', ModelSelection>>
}

export interface ProvidersPayload {
  providers: ProviderInstance[]
  runtimeModes: readonly RuntimeMode[]
  defaults: { modelSelection: ModelSelection; runtimeMode: RuntimeMode }
  /** #96: the model a Start in each project runs with no saved choice; `null` when the repo policy names none. Absent from older bridges. */
  policyModels?: Record<string, (ModelSelection & { policyModel: string }) | null>
  /** #804: what Auto picks per tier and lane. Absent from older bridges, which hides the Auto item. */
  auto?: AutoTable
  /** ENV-4 (#744): the T3 environments a Start may name, local first. Absent from older bridges. */
  environments?: EnvironmentOption[]
}

const MODEL_KEY = 'picker.modelSelection'
/** #804: stored under `MODEL_KEY` beside a saved model, so one key holds the whole choice: Auto, a model and level, or (empty) Repo policy. */
const AUTO_VALUE = 'auto'
const RUNTIME_KEY = 'picker.runtimeMode'

/** `runtimeMode` -> the header control's short label (claude-conductor (retired) picker-page-design.md "Provider and approval pickers"). */
export const RUNTIME_MODE_LABELS: Record<RuntimeMode, string> = {
  'approval-required': 'Ask',
  'auto-accept-edits': 'Edits',
  auto: 'Auto',
  'full-access': 'Full',
}

function findModel(providers: readonly ProviderInstance[], selection: ModelSelection): ProviderModel | undefined {
  return providers.find((p) => p.instanceId === selection.instanceId)?.models.find((m) => m.model === selection.model)
}

function parseModelSelection(raw: string): ModelSelection | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'instanceId' in parsed &&
      'model' in parsed &&
      typeof parsed.instanceId === 'string' &&
      typeof parsed.model === 'string'
    ) {
      const options = 'options' in parsed && Array.isArray(parsed.options) ? (parsed.options as ModelSelection['options']) : undefined
      return { instanceId: parsed.instanceId, model: parsed.model, ...(options === undefined ? {} : { options }) }
    }
    return null
  } catch {
    return null
  }
}

/**
 * The stored provider+model choice if it still names a real instance/model
 * in `payload.providers`, else `null`. #96: `null` means the owner saved nothing,
 * so a Start sends no `modelSelection` and the bridge applies the repo policy.
 */
export function loadModelSelection(storage: Storage, payload: ProvidersPayload): ModelSelection | null {
  const raw = storage.getItem(MODEL_KEY)
  const stored = raw === null ? null : parseModelSelection(raw)
  const model = stored === null ? undefined : findModel(payload.providers, stored)
  if (stored === null || model === undefined) return null
  // #804: a saved level the model no longer lists is dropped, so a launch never sends one the bridge would refuse.
  const level = stored.options?.find((o) => o.id === model.reasoning?.optionId)
  if (stored.options !== undefined && (level === undefined || !model.reasoning?.levels.some((l) => l.id === level.value))) return { instanceId: stored.instanceId, model: stored.model }
  return stored
}

/** #804: true when the saved choice is Auto and the bridge lists an Auto table. */
export function loadAuto(storage: Storage, payload: ProvidersPayload): boolean {
  return payload.auto !== undefined && storage.getItem(MODEL_KEY) === AUTO_VALUE
}

export function saveAuto(storage: Storage): void {
  storage.setItem(MODEL_KEY, AUTO_VALUE)
}



/** #96: "Repo policy" clears the saved choice. `Storage` has no remove, so an empty value stands for unset (it fails to parse). */
export function clearModelSelection(storage: Storage): void {
  storage.setItem(MODEL_KEY, '')
}

export function saveModelSelection(storage: Storage, value: ModelSelection): void {
  storage.setItem(MODEL_KEY, JSON.stringify(value))
}

/** Same fallback rule as `loadModelSelection`, checked against `payload.runtimeModes`. */
export function loadRuntimeMode(storage: Storage, payload: ProvidersPayload): RuntimeMode {
  const raw = storage.getItem(RUNTIME_KEY)
  if (raw !== null && (payload.runtimeModes as readonly string[]).includes(raw)) return raw as RuntimeMode
  return payload.defaults.runtimeMode
}

export function saveRuntimeMode(storage: Storage, value: RuntimeMode): void {
  storage.setItem(RUNTIME_KEY, value)
}

