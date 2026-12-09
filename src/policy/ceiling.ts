import { z } from 'zod'

/**
 * docketship#4088 (reqts/policy-guards.md): the workspace ceiling. A key in the default config that no registry entry or repo
 * file can exceed. `auto_merge: false` lets no repo auto-merge; `risk: some` lets no repo read `low`. An absent key caps nothing.
 */
export const CeilingSchema = z
  .object({ auto_merge: z.boolean(), risk: z.enum(['low', 'some', 'high']) })
  .partial()
  .strict()
export type Ceiling = z.infer<typeof CeilingSchema>
type Risk = NonNullable<Ceiling['risk']>

/** Set on a resolved key when the ceiling changed its value; `from` is the value the layers resolved before the cap. */
export interface Capped {
  by: 'ceiling'
  from: unknown
}

const RISK_ORDER: readonly Risk[] = ['low', 'some', 'high']
const isRisk = (value: unknown): value is Risk => RISK_ORDER.includes(value as Risk)

/** The more cautious of `value` and the ceiling's risk (order low, some, high). A value that is not a risk passes through. */
export function capRisk<T>(value: T, ceiling: Ceiling | undefined): T | Risk {
  if (ceiling?.risk === undefined || !isRisk(value)) return value
  return RISK_ORDER.indexOf(value) >= RISK_ORDER.indexOf(ceiling.risk) ? value : ceiling.risk
}

/** `auto_merge` is `repo && ceiling`; an absent ceiling key caps nothing. */
function capAutoMerge<T>(value: T, ceiling: Ceiling | undefined): T | false {
  return ceiling?.auto_merge === false && value === true ? false : value
}

/** `scope_risk.story` is capped like `risk`; an unset story and every other scope pass through. */
function capScopeRisk<T>(value: T, ceiling: Ceiling | undefined): T {
  if (typeof value !== 'object' || value === null || !('story' in value)) return value
  const story = capRisk(value.story, ceiling)
  return story === value.story ? value : { ...value, story }
}

/** What the ceiling does to one policy key's value, or `undefined` when the ceiling does not touch that key. */
export function capKey(key: string, value: unknown, ceiling: Ceiling | undefined): { value: unknown; capped?: Capped } | undefined {
  const next = key === 'auto_merge' ? capAutoMerge(value, ceiling) : key === 'risk' ? capRisk(value, ceiling) : key === 'scope_risk' ? capScopeRisk(value, ceiling) : undefined
  if (next === undefined) return undefined
  return JSON.stringify(next) === JSON.stringify(value) ? { value } : { value: next, capped: { by: 'ceiling', from: value } }
}

/** `values` with `auto_merge`, `risk` and `scope_risk.story` capped. The hub calls it on a registry entry after the repo file is laid over it, the one place `resolvePolicy` is not. */
export function applyCeiling<T extends { auto_merge?: unknown; risk?: unknown; scope_risk?: unknown }>(values: T, ceiling: Ceiling | undefined): T {
  if (ceiling === undefined) return values
  const out: T = { ...values }
  for (const key of ['auto_merge', 'risk', 'scope_risk'] as const) {
    if (out[key] === undefined) continue
    const capped = capKey(key, out[key], ceiling)
    if (capped !== undefined) out[key] = capped.value as T[typeof key]
  }
  return out
}
