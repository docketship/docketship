// docketship#2035: the committed story diagram is the rows' rendering, byte for byte.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { STORY_ROWS, renderStoryDiagram } from '../../../packages/core/src/index.ts'

describe('packages/core/diagrams/story.mmd', () => {
  it('equals renderStoryDiagram() byte for byte (run `pnpm --filter @docketship/core gen:diagrams` to refresh)', () => {
    const committed = readFileSync(new URL('../../../packages/core/diagrams/story.mmd', import.meta.url), 'utf8')
    expect(committed).toBe(renderStoryDiagram())
  })

  it('starts at a Facts node and draws one edge per base row, in order, labelled with its guard text', () => {
    const lines = renderStoryDiagram().trimEnd().split('\n')
    expect(lines.slice(0, 2)).toEqual(['stateDiagram-v2', '  [*] --> Facts'])
    const base = STORY_ROWS.filter((r) => r.phase === 'base')
    expect(lines.slice(2, 2 + base.length)).toEqual(base.map((r, i) => `  Facts --> ${r.to}: ${i + 1} ${r.guard}`))
  })

  it('draws the override edge from Ready and from Stopped', () => {
    const override = STORY_ROWS.find((r) => r.phase === 'override')
    const text = renderStoryDiagram()
    expect(text).toContain(`  Ready --> ${override?.to}: ${override?.guard}\n`)
    expect(text).toContain(`  Stopped --> ${override?.to}: ${override?.guard}\n`)
  })
})
