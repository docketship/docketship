import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { cellProblem } from '../../src/model-select/cell-problem.js'
import { DEFAULT_TABLE } from '../../src/model-select/table.js'
import { LANES, CATEGORIES } from '../../src/model-select/types.js'
import { readProviderCache } from '../../src/t3/provider-cache.js'

// tests/fixtures/t3-caches holds the entries of ~/.t3/caches/{opencode,claudeAgent}.json (T3 OpenCode 2.1.1, read on Beta 2026-10-26) for the models the table names.
const CATALOG = readProviderCache(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/t3-caches'))

describe('default model table (#849)', () => {
  it('reads both provider instances from the fixture cache', () => {
    expect(CATALOG.map((p) => p.instanceId).sort()).toEqual(['claudeAgent', 'opencode'])
  })

  for (const tier of CATEGORIES) for (const lane of LANES) {
    it(`${tier}/${lane} names a model and reasoning level that T3 lists`, () => {
      expect(cellProblem(CATALOG, DEFAULT_TABLE[tier][lane])).toBeNull()
    })
  }

  it('reports a cell whose model the catalog lacks, so the check above is not vacuous', () => {
    const cell = { ...DEFAULT_TABLE.menial.openrouter, model: 'openrouter/deepseek/deepseek-v4.1-flash-gone' }
    expect(cellProblem(CATALOG, cell)).toContain('does not list')
  })
})
