// Renders the thread Mermaid stateDiagram from THREAD_ROWS. packages/core/scripts/gen-diagrams.ts writes it to diagrams/thread.mmd.
import { THREAD_ROWS } from './thread-rows.ts'

/** The full thread.mmd text. A `Facts` node stands for the subject's launches and bound threads; each row is an edge to its state, numbered in evaluation order and labelled with its guard. */
export function renderThreadDiagram(): string {
  const lines = ['stateDiagram-v2', '  [*] --> Facts']
  THREAD_ROWS.forEach((row, i) => lines.push(`  Facts --> ${row.to}: ${i + 1} ${row.guard}`))
  return lines.join('\n') + '\n'
}
