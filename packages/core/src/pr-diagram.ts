// Renders the PR Mermaid stateDiagram from PR_ROWS. packages/core/scripts/gen-diagrams.ts writes it to diagrams/pr.mmd.
import { PR_ROWS } from './pr-rows.ts'

/** The full pr.mmd text. A `Facts` node stands for the PR's facts; each row is an edge to its state, numbered in evaluation order and labelled with its guard. */
export function renderPrDiagram(): string {
  const lines = ['stateDiagram-v2', '  [*] --> Facts']
  PR_ROWS.forEach((row, i) => lines.push(`  Facts --> ${row.to}: ${i + 1} ${row.guard}`))
  return lines.join('\n') + '\n'
}
