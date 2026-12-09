// docketship#2045: the committed PR diagram is the rows' rendering, byte for byte.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { PR_ROWS, renderPrDiagram } from '../../../packages/core/src/index.ts'

describe('packages/core/diagrams/pr.mmd', () => {
  it('equals renderPrDiagram() byte for byte (run `pnpm --filter @docketship/core gen:diagrams` to refresh)', () => {
    const committed = readFileSync(new URL('../../../packages/core/diagrams/pr.mmd', import.meta.url), 'utf8')
    expect(committed).toBe(renderPrDiagram())
  })

  it('starts at a Facts node and draws one edge per row, in order, labelled with its guard text', () => {
    const lines = renderPrDiagram().trimEnd().split('\n')
    expect(lines.slice(0, 2)).toEqual(['stateDiagram-v2', '  [*] --> Facts'])
    expect(lines.slice(2)).toEqual(PR_ROWS.map((r, i) => `  Facts --> ${r.to}: ${i + 1} ${r.guard}`))
  })
})
