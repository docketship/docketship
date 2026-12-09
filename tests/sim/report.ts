// reqts/picker-sim.md "Report": one run's counts by final state and its invariant violations, as plain text.
import type { Violation } from './invariants.js'
import type { TickView } from './world.js'

export interface RunResult {
  seed: number
  ticks: number
  final: TickView
  violations: Violation[]
}

/** The violations of a run with a repeat of the same code on the same key dropped (the stuck and owner-only checks fire on every later tick too). */
export function firstViolations(violations: readonly Violation[]): Violation[] {
  const seen = new Set<string>()
  return violations.filter((v) => {
    const id = `${v.code}|${v.key}`
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

function finalCounts(view: TickView): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const row of view.rows) if (row.kind === 'story') counts[row.presentation.section] = (counts[row.presentation.section] ?? 0) + 1
  return counts
}

export function reportText(results: readonly RunResult[]): string {
  const lines = ['picker sim report']
  for (const r of results) {
    const counts = Object.entries(finalCounts(r.final)).map(([section, n]) => `${section}=${n}`).join(' ')
    const first = firstViolations(r.violations)
    lines.push(`seed ${r.seed}: ${r.ticks} ticks, stories by final section: ${counts}; ${first.length} violation(s)`)
    const codes = [...new Set(first.map((v) => v.code))]
    for (const code of codes) {
      const ofCode = first.filter((v) => v.code === code)
      for (const v of ofCode.slice(0, 2)) lines.push(`  tick ${v.tick} ${v.code} ${v.key}: ${v.detail} [${v.trace}]`)
      if (ofCode.length > 2) lines.push(`  ${code}: ${ofCode.length - 2} more`)
    }
  }
  return lines.join('\n')
}
