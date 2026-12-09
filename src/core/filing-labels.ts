// docketship#1689: the labels a story filed by automation carries; reqts/mechanical-story-approval.md.
export const MECHANICAL_KINDS = ['red-check', 'flaky-test', 'leaked-resource', 'refactor'] as const
type MechanicalKind = (typeof MECHANICAL_KINDS)[number]

export interface FilingInput {
  finding: MechanicalKind
  /** The repo's story-scope risk (`scope_risk.story ?? risk`); undefined when the repo is unregistered. */
  risk: string | undefined
}

/** A mechanical finding in a risk-low repo starts approved; every kind records its origin in `mechanical/<kind>`. */
export function filingLabels({ finding, risk }: FilingInput): string[] {
  return risk === 'low' ? ['approved', `mechanical/${finding}`] : [`mechanical/${finding}`]
}
