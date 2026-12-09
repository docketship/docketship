// Renders the story-transitions Mermaid stateDiagram from STORY_TRANSITIONS. packages/core/scripts/gen-diagrams.ts writes it to diagrams/story-transitions.mmd.
import { STORY_TRANSITIONS } from './story-transitions.ts'

/** The full story-transitions.mmd text: one edge per transition, in table order, labelled `[<actor>] <event>` (a Mermaid state-diagram label cannot hold a second colon). */
export function renderStoryTransitionsDiagram(): string {
  const lines = ['stateDiagram-v2']
  for (const t of STORY_TRANSITIONS) lines.push(`  ${t.from} --> ${t.to}: [${t.actor}] ${t.event}`)
  return lines.join('\n') + '\n'
}
