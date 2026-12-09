// Renders the story Mermaid stateDiagram from STORY_ROWS. packages/core/scripts/gen-diagrams.ts writes it to diagrams/story.mmd.
import { STORY_ROWS } from './story-rows.ts'

/** The full story.mmd text. A `Facts` node stands for the story's facts; each base row is an edge to its state, numbered in evaluation order and labelled with its guard. */
export function renderStoryDiagram(): string {
  const lines = ['stateDiagram-v2', '  [*] --> Facts']
  let n = 0
  for (const row of STORY_ROWS) {
    if (row.phase === 'base') lines.push(`  Facts --> ${row.to}: ${++n} ${row.guard}`)
    else lines.push(`  Ready --> ${row.to}: ${row.guard}`, `  Stopped --> ${row.to}: ${row.guard}`)
  }
  return lines.join('\n') + '\n'
}
