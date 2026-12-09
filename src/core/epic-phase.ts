// docketship#2953 (reqts/picker-home-redesign.md, piece 1): an epic carries one phase, set as a `phase:<name>` label on the epic issue.
const EPIC_PHASES = ['explore', 'build', 'tail'] as const
export type EpicPhase = (typeof EPIC_PHASES)[number]

/** The phase an epic's labels name: exactly one of `phase:explore`, `phase:build`, `phase:tail`. Two phase labels, or none, read as no phase. */
export function epicPhaseOf(labels: readonly string[]): EpicPhase | null {
  const found = EPIC_PHASES.filter((phase) => labels.includes(`phase:${phase}`))
  return found.length === 1 ? (found[0] ?? null) : null
}

