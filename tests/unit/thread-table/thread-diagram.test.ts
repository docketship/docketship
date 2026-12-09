// docketship#2053: the committed thread diagram is the rows' rendering, byte for byte.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { THREAD_ROWS, renderThreadDiagram } from '../../../packages/core/src/index.ts'

describe('packages/core/diagrams/thread.mmd', () => {
  it('equals renderThreadDiagram() byte for byte (run `pnpm --filter @docketship/core gen:diagrams` to refresh)', () => {
    const committed = readFileSync(new URL('../../../packages/core/diagrams/thread.mmd', import.meta.url), 'utf8')
    expect(committed).toBe(renderThreadDiagram())
  })

  it('starts at a Facts node and draws one edge per row, in order, labelled with its guard text', () => {
    const lines = renderThreadDiagram().trimEnd().split('\n')
    expect(lines.slice(0, 2)).toEqual(['stateDiagram-v2', '  [*] --> Facts'])
    expect(lines.slice(2)).toEqual(THREAD_ROWS.map((r, i) => `  Facts --> ${r.to}: ${i + 1} ${r.guard}`))
  })
})
