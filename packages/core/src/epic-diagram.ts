// Renders the epic Mermaid stateDiagram from EPIC_ROWS. packages/core/scripts/gen-diagrams.ts writes it to diagrams/epic.mmd.
import { EPIC_ROWS } from './epic-rows.ts'

/** The full epic.mmd text. A `Facts` node stands for the epic's facts; each base row is an edge to its state, numbered in evaluation order and labelled with its guard. An epic has no Stopped state, so the override edge leaves Ready only. */
export function renderEpicDiagram(): string {
  const lines = ['stateDiagram-v2', '  [*] --> Facts']
  let n = 0
  for (const row of EPIC_ROWS) {
    if (row.phase === 'base') lines.push(`  Facts --> ${row.to}: ${++n} ${row.guard}`)
    else lines.push(`  Ready --> ${row.to}: ${row.guard}`)
  }
  return lines.join('\n') + '\n'
}
