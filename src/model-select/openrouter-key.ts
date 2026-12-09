import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { envFromFile } from './env-file.js'
import { advanceBaseline, weeklyFromConfig, type WeekBaseline, type WeeklyBudget, type WeeklyConfig } from './openrouter-week.js'
import type { OpenRouterKey } from './quota.js'

const KeyBudget = z.object({ limit_usd: z.number(), spend_usd: z.number(), remaining_usd: z.number(), reset_interval: z.string().nullable().optional(), resets_at: z.string().nullable().optional() })
const KeyResponse = z.object({
  data: z.object({ limit_remaining: z.number().nullable().optional(), usage: z.number().optional(), effective_budget: KeyBudget.nullable().optional(), label: z.string().nullable().optional(), workspace_id: z.string().nullable().optional() }),
})

/** The key's own weekly budget (`data.effective_budget` with a weekly `reset_interval`), or undefined when the key has none. */
function keyWeekly(budget: z.infer<typeof KeyBudget> | null | undefined): WeeklyBudget | undefined {
  if (budget === null || budget === undefined || budget.reset_interval !== 'weekly') return undefined
  return { source: 'key', allowanceUsd: budget.limit_usd, spendUsd: budget.spend_usd, remainingUsd: Math.max(0, budget.remaining_usd), resetsAt: budget.resets_at ?? null }
}

/** #3316: where the config fallback keeps the key's `usage` at the week's start. */
export interface WeekBaselineStore {
  read(): WeekBaseline | null
  write(baseline: WeekBaseline): void
}

/** #3316: the config fallback for a key with no weekly budget of its own. */
interface WeeklyFallback {
  config: WeeklyConfig
  store: WeekBaselineStore
  now(): Date
}
const ModelsResponse = z.object({ data: z.array(z.object({ id: z.string(), pricing: z.object({ completion: z.string() }).partial().optional() })) })

/**
 * #817: `GET https://openrouter.ai/api/v1/key` for the key's remaining USD credit. Rejects on a non-2xx answer or an unexpected body.
 * #3316: a key with a weekly budget reports it (`weekly.source` is `key`); with none, `deps.weekly` supplies the config allowance against the stored baseline.
 */
export async function readOpenRouterKey(deps: { apiKey: string; fetch: typeof fetch; weekly?: WeeklyFallback }): Promise<OpenRouterKey> {
  const res = await deps.fetch('https://openrouter.ai/api/v1/key', { headers: { authorization: `Bearer ${deps.apiKey}` }, signal: AbortSignal.timeout(5_000) })
  if (!res.ok) throw new Error(`openrouter /key answered ${res.status}`)
  const parsed = KeyResponse.safeParse(await res.json())
  if (!parsed.success) throw new Error('openrouter /key body has no data.limit_remaining')
  const { data } = parsed.data
  const key: OpenRouterKey = { limitRemaining: data.limit_remaining ?? null }
  if (data.usage !== undefined) key.usage = data.usage
  if (data.label !== undefined && data.label !== null && data.label !== '') key.keyId = `${data.label}|${data.workspace_id ?? ''}`
  const fromKey = keyWeekly(data.effective_budget)
  if (fromKey !== undefined) return { ...key, weekly: fromKey }
  if (deps.weekly !== undefined && data.usage !== undefined) {
    const now = deps.weekly.now()
    const baseline = advanceBaseline(deps.weekly.store.read(), data.usage, now, deps.weekly.config.weekStarts)
    const { budget } = weeklyFromConfig(deps.weekly.config, data.usage, baseline, now)
    if (baseline !== deps.weekly.store.read()) deps.weekly.store.write(baseline)
    return { ...key, weekly: budget }
  }
  return key
}

/** #851: `GET https://openrouter.ai/api/v1/models` as model id -> USD per million output tokens. Rejects on a non-2xx answer or an unexpected body. */
async function readOpenRouterPrices(deps: { fetch: typeof fetch }): Promise<Map<string, number>> {
  const res = await deps.fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(5_000) })
  if (!res.ok) throw new Error(`openrouter /models answered ${res.status}`)
  const parsed = ModelsResponse.safeParse(await res.json())
  if (!parsed.success) throw new Error('openrouter /models body has no data[]')
  const prices = new Map<string, number>()
  for (const model of parsed.data.data) {
    const perToken = Number(model.pricing?.completion)
    if (model.pricing?.completion !== undefined && Number.isFinite(perToken)) prices.set(model.id, perToken * 1_000_000)
  }
  return prices
}

/** Strips `//` and `/* *\/` comments outside strings, so OpenCode's `opencode.jsonc` parses as JSON. */
const stripJsonComments = (text: string): string => text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, str: string | undefined) => str ?? '')

/**
 * #851: the OpenRouter key the bridge checks: `OPENROUTER_API_KEY`, else the key OpenCode's config gives the OpenRouter provider
 * (`{file:path}`, `{env:NAME}` or a literal), which is the key the OpenRouter lane spends. Undefined when neither names one.
 * #890: `OPENROUTER_API_KEY` is read from the bridge's process env, then from `envFile` (the file #873 added for TYPESAFE_API_KEY), so a
 * regenerated launchd plist cannot drop it.
 */
export function openRouterApiKey(deps: { env: Record<string, string | undefined>; home: string; envFile?: string }): string | undefined {
  const bridgeEnv = envFromFile(deps.env, deps.envFile)
  const fromEnv = bridgeEnv.OPENROUTER_API_KEY
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  for (const name of ['opencode.jsonc', 'opencode.json']) {
    let config: unknown
    try {
      config = JSON.parse(stripJsonComments(readFileSync(join(deps.home, '.config', 'opencode', name), 'utf8')))
    } catch {
      continue
    }
    const parsed = z.object({ provider: z.object({ openrouter: z.object({ options: z.object({ apiKey: z.string() }) }) }) }).safeParse(config)
    if (!parsed.success) continue
    const raw = parsed.data.provider.openrouter.options.apiKey
    const file = /^\{file:(.+)\}$/.exec(raw)?.[1]
    const env = /^\{env:(.+)\}$/.exec(raw)?.[1]
    try {
      const key = file !== undefined ? readFileSync(file.replace(/^~(?=\/)/, deps.home), 'utf8').trim() : env !== undefined ? (bridgeEnv[env] ?? '') : raw
      return key === '' ? undefined : key
    } catch {
      return undefined
    }
  }
  return undefined
}

/** One /models read serves picks for this long; OpenRouter prices change rarely. */
const PRICES_TTL_MS = 6 * 60 * 60 * 1000

/** #851: the selector's OpenRouter deps (key credit and per-model price), or none when no key is found. */
export function openRouterDeps(deps: { env: Record<string, string | undefined>; home: string; envFile?: string; fetch: typeof fetch; now?: () => number; weekly?: Omit<WeeklyFallback, 'now'> }): {
  openRouterKey?(): Promise<OpenRouterKey | null>
  openRouterPrice?(model: string): Promise<number | null>
} {
  const apiKey = openRouterApiKey(deps)
  if (apiKey === undefined) return {}
  const now = deps.now ?? Date.now
  let cached: { at: number; prices: Promise<Map<string, number>> } | undefined
  return {
    openRouterKey: () => readOpenRouterKey({ apiKey, fetch: deps.fetch, ...(deps.weekly === undefined ? {} : { weekly: { ...deps.weekly, now: () => new Date(now()) } }) }),
    openRouterPrice: async (model) => {
      if (cached === undefined || now() - cached.at > PRICES_TTL_MS) {
        const prices = readOpenRouterPrices({ fetch: deps.fetch })
        cached = { at: now(), prices }
        // A failed read is not cached, so the next pick retries it.
        prices.catch(() => {
          if (cached?.prices === prices) cached = undefined
        })
      }
      // A table cell names `openrouter/<OpenRouter model id>` (OpenCode's provider prefix).
      return (await cached.prices).get(model.replace(/^openrouter\//, '')) ?? null
    },
  }
}
