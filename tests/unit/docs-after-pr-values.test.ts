// docketship#115: docs/configuration.md must list every value of AFTER_PR_VALUES in the `after_pr` row, and no value outside them.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { AFTER_PR_VALUES } from '../../src/core/model.js'

const root = fileURLToPath(new URL('../../', import.meta.url))

describe('docs/configuration.md after_pr row', () => {
  const rows = readFileSync(join(root, 'docs/configuration.md'), 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('| `after_pr` |'))
  const valuesCell = rows[0]?.split('|')[2] ?? ''
  const named = [...valuesCell.matchAll(/`([^`]+)`/g)].map((m) => m[1])

  it('has exactly one after_pr row', () => {
    expect(rows).toHaveLength(1)
  })

  it('names every AFTER_PR_VALUES entry', () => {
    for (const value of AFTER_PR_VALUES) expect(named).toContain(value)
  })

  it('names no value outside AFTER_PR_VALUES', () => {
    for (const value of named) expect(AFTER_PR_VALUES as readonly string[]).toContain(value)
  })
})
