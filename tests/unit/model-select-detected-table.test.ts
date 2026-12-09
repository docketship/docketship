// #2348: the default model table follows the providers T3 reports; a user without a Claude or OpenCode instance gets cells that name an instance they have.
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { cellProblem } from '../../src/model-select/cell-problem.js'
import { DEFAULT_TABLE, tableFor } from '../../src/model-select/table.js'
import { LANES, CATEGORIES } from '../../src/model-select/types.js'
import type { ProviderInstance } from '../../src/config/config.js'
import { readProviderCache } from '../../src/t3/provider-cache.js'

const CATALOG = readProviderCache(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/t3-caches'))

const CODEX: ProviderInstance = {
  instanceId: 'codex',
  label: 'Codex',
  models: [
    { model: 'gpt-5.5', label: 'GPT-5.5' },
    { model: 'gpt-5.5-mini', label: 'GPT-5.5 mini' },
  ],
}

describe('tableFor with detected providers (#2348)', () => {
  it('keeps the built-in table when T3 reports the Claude and OpenCode instances it names', () => {
    expect(tableFor(undefined, CATALOG)).toEqual(DEFAULT_TABLE)
  })

  it('keeps the built-in table when no provider was detected', () => {
    expect(tableFor(undefined, [])).toEqual(DEFAULT_TABLE)
    expect(tableFor(undefined, undefined)).toEqual(DEFAULT_TABLE)
  })

  it('fills each cell from the one instance T3 reports when it is neither claudeAgent nor opencode', () => {
    const table = tableFor(undefined, [CODEX])
    for (const tier of CATEGORIES) for (const lane of LANES) {
      expect(table[tier][lane].instanceId, `${tier}/${lane}`).toBe('codex')
      expect(cellProblem([CODEX], table[tier][lane]), `${tier}/${lane}`).toBeNull()
    }
  })

  it('replaces only the cells whose instance is missing: a Claude-only user keeps the Claude lane and routes overflow to a Claude cell', () => {
    const claudeOnly = CATALOG.filter((p) => p.instanceId === 'claudeAgent')
    const table = tableFor(undefined, claudeOnly)
    for (const tier of CATEGORIES) {
      expect(table[tier].claude).toEqual(DEFAULT_TABLE[tier].claude)
      expect(table[tier].openrouter.instanceId).toBe('claudeAgent')
      expect(cellProblem(claudeOnly, table[tier].openrouter)).toBeNull()
    }
  })

  it('lets a config cell override a detected cell', () => {
    const cell = { instanceId: 'codex', model: 'gpt-5.5-mini' }
    expect(tableFor({ table: { menial: { claude: cell } } }, [CODEX]).menial.claude).toEqual(cell)
  })
})
