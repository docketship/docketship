// Writes packages/core/diagrams/story.mmd, story-transitions.mmd, pr.mmd, epic.mmd and thread.mmd from the transition tables:
// node --experimental-strip-types packages/core/scripts/gen-diagrams.ts
import { writeFileSync } from 'node:fs'
import { renderEpicDiagram } from '../src/epic-diagram.ts'
import { renderPrDiagram } from '../src/pr-diagram.ts'
import { renderStoryDiagram } from '../src/story-diagram.ts'
import { renderStoryTransitionsDiagram } from '../src/story-transitions-diagram.ts'
import { renderThreadDiagram } from '../src/thread-diagram.ts'

writeFileSync(new URL('../diagrams/story.mmd', import.meta.url), renderStoryDiagram())
writeFileSync(new URL('../diagrams/story-transitions.mmd', import.meta.url), renderStoryTransitionsDiagram())
writeFileSync(new URL('../diagrams/pr.mmd', import.meta.url), renderPrDiagram())
writeFileSync(new URL('../diagrams/epic.mmd', import.meta.url), renderEpicDiagram())
writeFileSync(new URL('../diagrams/thread.mmd', import.meta.url), renderThreadDiagram())
