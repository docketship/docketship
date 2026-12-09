import type { LimitsDraft } from '../settings-limits-card.js'
import type { HubPasskeys, PolicyCeilingView } from '../settings-types.js'
import type { Viewer } from '../views-api.js'

// docketship v2 Settings (reqts/v2-subpages.md, S5): the values the page derives from what the v1 cards already read. No React, no I/O.

type CeilingRow = PolicyCeilingView['repos'][number]

/** How many repos the workspace ceiling changes. */
export const cappedCount = (view: PolicyCeilingView): number => view.repos.filter((row) => row.capped).length

/** The status line's "N need a look" entries: a hub with no `hub.origin` (no passkey can register) and a ceiling that caps a repo. */
export function attentionItems(passkeys: HubPasskeys | null, ceiling: PolicyCeilingView | null): string[] {
  const items: string[] = []
  if (passkeys !== null && !passkeys.configured) items.push('passkeys (hub.origin unset)')
  const capped = ceiling === null ? 0 : cappedCount(ceiling)
  if (capped > 0) items.push(`policy ceiling caps ${capped} ${capped === 1 ? 'repo' : 'repos'}`)
  return items
}

/** The status line's lead: "signed in as <login>", "no login", or nothing before the viewer reads. */
export function signedInText(viewer: Viewer | null): string {
  if (viewer === null) return ''
  return viewer.login === null || viewer.login === undefined ? 'no login' : `signed in as ${viewer.login}`
}

export const gateText = (gate: CeilingRow['declared']): string => `auto_merge ${gate.auto_merge}, risk ${gate.risk}`

/** The keys whose effective value differs from the declared one, "risk" or "auto_merge, risk". */
export const cappedKeys = (row: CeilingRow): string => (['auto_merge', 'risk'] as const).filter((key) => row.declared[key] !== row.effective[key]).join(', ')

/** The ModelsCard threshold's problem as a sentence, or null for a number from 0 to 100. A blank is a problem: `Number('')` is 0, which diverts every autostart story off Claude. */
export function thresholdProblem(text: string): string | null {
  const trimmed = text.trim()
  const n = trimmed === '' ? Number.NaN : Number(trimmed)
  return Number.isFinite(n) && n >= 0 && n <= 100 ? null : 'Enter a number from 0 to 100.'
}

interface LimitRule {
  min: number
  max?: number
  whole: boolean
}

/** The range of each LimitsCard field, the same numbers the inputs' `min`, `max` and `step` carry. A blank field is not a problem: it means the default. */
const LIMIT_RULES: Record<keyof LimitsDraft, LimitRule> = {
  machineThreads: { min: 1, whole: true },
  machineHourly: { min: 0, whole: true },
  machineLoad: { min: 0.1, whole: false },
  machineAdmitLoad: { min: 0.01, whole: false },
  machineAdmitBusy: { min: 0.01, max: 1, whole: false },
  machineMinFreeGb: { min: 0, whole: false },
  totalThreads: { min: 1, whole: true },
  totalHourly: { min: 0, whole: true },
  parkAfter: { min: 0, whole: true },
}

function limitProblem(text: string, rule: LimitRule): string | null {
  const trimmed = text.trim()
  if (trimmed === '') return null
  const n = Number(trimmed)
  const inRange = Number.isFinite(n) && n >= rule.min && (rule.max === undefined || n <= rule.max) && (!rule.whole || Number.isInteger(n))
  if (inRange) return null
  if (rule.max !== undefined) return `Enter a number from ${rule.min} to ${rule.max}.`
  return `Enter a ${rule.whole ? 'whole number, ' : 'number, '}${rule.min} or more.`
}

/** The fields of a LimitsCard draft that fail their range, each with its sentence. An empty object means the draft may be saved. */
export function limitsProblems(draft: LimitsDraft): Partial<Record<keyof LimitsDraft, string>> {
  const problems: Partial<Record<keyof LimitsDraft, string>> = {}
  for (const key of Object.keys(LIMIT_RULES) as Array<keyof LimitsDraft>) {
    const problem = limitProblem(draft[key], LIMIT_RULES[key])
    if (problem !== null) problems[key] = problem
  }
  return problems
}

/** The totals column's name in sentence case, for the inputs' accessible names: "Both machines", "All 3 machines", or "Total" when the hub lists one machine. */
export const totalColumnName = (machines: number | undefined): string => (machines === undefined || machines < 2 ? 'Total' : machines === 2 ? 'Both machines' : `All ${machines} machines`)

/** The LimitsCard's totals column head for the number of machines the hub reads (the bridge's own view has one). */
export function totalColumnLabel(machines: number | undefined): string {
  if (machines === undefined || machines < 2) return 'THIS MACHINE ONLY'
  return machines === 2 ? 'BOTH MACHINES' : `ALL ${machines} MACHINES`
}
