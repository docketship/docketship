// docketship#2044: the committed epic diagram is the rows' rendering, byte for byte.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { EPIC_ROWS, renderEpicDiagram } from '../../../packages/core/src/index.ts'

describe('packages/core/diagrams/epic.mmd', () => {
  it('equals renderEpicDiagram() byte for byte (run `pnpm --filter @docketship/core gen:diagrams` to refresh)', () => {
    const committed = readFileSync(new URL('../../../packages/core/diagrams/epic.mmd', import.meta.url), 'utf8')
    expect(committed).toBe(renderEpicDiagram())
  })

  it('starts at a Facts node and draws one edge per base row, in order, labelled with its guard text', () => {
    const lines = renderEpicDiagram().trimEnd().split('\n')
    expect(lines.slice(0, 2)).toEqual(['stateDiagram-v2', '  [*] --> Facts'])
    const base = EPIC_ROWS.filter((r) => r.phase === 'base')
    expect(lines.slice(2, 2 + base.length)).toEqual(base.map((r, i) => `  Facts --> ${r.to}: ${i + 1} ${r.guard}`))
  })

  it('draws the override edge from Ready only, because an epic has no Stopped state', () => {
    const override = EPIC_ROWS.find((r) => r.phase === 'override')
    const text = renderEpicDiagram()
    expect(text).toContain(`  Ready --> ${override?.to}: ${override?.guard}\n`)
    expect(text).not.toContain('Stopped')
  })
})
