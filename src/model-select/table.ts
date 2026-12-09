import type { ProviderInstance } from '../config/config.js'
import { CATEGORIES, LANES, type Category, type Lane, type ModelSelectConfig, type ModelTable, type SelectedModel } from './types.js'

// Overflow lane (docketship#734): carries 1 to 1.5 days a week, after the Claude accounts run out, inside a $25/week OpenRouter key cap (more overflow than that buys another Claude Max seat).
// 2026-10-26 pass: T3's OpenCode cache on two machines lists these ids; the pinned 10-24 ids were missing on one.
const variant = (model: string, level: string): SelectedModel => ({ instanceId: 'opencode', model, options: [{ id: 'variant', value: level }] })
const DEEPSEEK = variant('openrouter/~deepseek/deepseek-v4-flash-latest', 'low') // alias: follows each V4 Flash release (1017 scores 45 on the AA index)
const GLM = variant('openrouter/~z-ai/glm-flash-latest', 'high')
const MIMO = variant('openrouter/xiaomi/mimo-v2.6-pro', 'thinking') // AA 46, under Gemini 3.8 Flash's price; its only reasoning levels are none and thinking
const claude = (model: string, effort: string): SelectedModel => ({ instanceId: 'claudeAgent', model, options: [{ id: 'effort', value: effort }] })
// #873: daily is most autostarts (181 of 239 picks on 2026-10-26), so Sonnet there; Opus stays on the deep tier.
const SONNET = (effort: string): SelectedModel => claude('claude-sonnet-5-5', effort)
const OPUS = (effort: string): SelectedModel => claude('claude-opus-5-5', effort)

// docketship#5100: both daily rows keep Sonnet on the Claude lane, because no subscription model beats it on prose without
// Opus credit spend. They differ on the OpenRouter lane: DeepSeek is 81st percentile on knowledge against GLM-5.3-Flash's 62nd
// (BenchLM capability percentiles, read 2026-12-01).
export const DEFAULT_TABLE: ModelTable = {
  menial: { claude: SONNET('low'), openrouter: DEEPSEEK },
  'daily-coding': { claude: SONNET('high'), openrouter: GLM },
  'daily-general': { claude: SONNET('high'), openrouter: DEEPSEEK },
  deep: { claude: OPUS('xhigh'), openrouter: MIMO },
}

export const DEFAULT_THRESHOLD = 70

/** The model a provider instance runs when nothing names one: its first listed model, at the instance's default reasoning level. */
function firstModelOf(instance: ProviderInstance): SelectedModel | undefined {
  const model = instance.models[0]
  if (model === undefined) return undefined
  const reasoning = model.reasoning
  const options = reasoning?.defaultLevel === undefined ? [] : [{ id: reasoning.optionId, value: reasoning.defaultLevel }]
  return { instanceId: instance.instanceId, model: model.model, ...(options.length === 0 ? {} : { options }) }
}

/**
 * #2348: the built-in table names the `claudeAgent` and `opencode` instances. A cell whose instance T3 does not report takes the other lane's
 * cell for the same tier when that instance is reported, else the first model of the first reported instance. With no provider detected the
 * built-in table stands.
 */
function detectedTable(providers: readonly ProviderInstance[] | undefined): ModelTable {
  const table = structuredClone(DEFAULT_TABLE)
  if (providers === undefined || providers.length === 0) return table
  const reported = new Set(providers.map((p) => p.instanceId))
  const anyModel = providers.map(firstModelOf).find((cell) => cell !== undefined)
  for (const category of CATEGORIES) for (const lane of LANES) {
    if (reported.has(table[category][lane].instanceId)) continue
    const other = LANES.find((l) => l !== lane) as Lane
    const sibling = DEFAULT_TABLE[category][other]
    const replacement = reported.has(sibling.instanceId) ? structuredClone(sibling) : anyModel
    if (replacement !== undefined) table[category][lane] = structuredClone(replacement)
  }
  return table
}

/** The override row for a category: its own cell, else the bare `daily` cell stored before the kind split. */
function rowOverride(table: ModelSelectConfig['table'], category: Category): Partial<Record<Lane, SelectedModel>> | undefined {
  if (table === undefined) return undefined
  const own = table[category]
  if (own !== undefined) return own
  return category === 'daily-coding' || category === 'daily-general' ? table.daily : undefined
}

/** The default table (from the providers T3 reports, when given) with each cell the config names replaced. */
export function tableFor(config: ModelSelectConfig | undefined, providers?: readonly ProviderInstance[]): ModelTable {
  const table = detectedTable(providers)
  for (const category of CATEGORIES) {
    const row = rowOverride(config?.table, category)
    if (row === undefined) continue
    for (const lane of LANES) {
      const cell = row[lane]
      if (cell !== undefined) table[category][lane] = cell
    }
  }
  return table
}

export const cellOf = (table: ModelTable, category: Category, lane: Lane): SelectedModel => table[category][lane]

/** docketship#3835: the model of the escalated Fix: `config.escalation`, else the strongest Claude cell the table holds (the `deep` tier's `claude` lane, Opus at `xhigh` by default). */
export function escalationCellOf(config: ModelSelectConfig | undefined, providers?: readonly ProviderInstance[]): SelectedModel {
  return config?.escalation ?? cellOf(tableFor(config, providers), 'deep', 'claude')
}
