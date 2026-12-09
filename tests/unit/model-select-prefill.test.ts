// docketship#2347: the setup page prefills the model table from the providers T3 reports. A default cell that T3 lists stays; a cell it does not list takes a model T3 does list.
import { describe, expect, it } from 'vitest'
import type { ProviderInstance } from '../../src/config/config.js'
import { prefillTable } from '../../src/model-select/prefill.js'
import { DEFAULT_TABLE } from '../../src/model-select/table.js'

const CODEX: ProviderInstance = {
  instanceId: 'codex',
  label: 'Codex',
  models: [
    { model: 'gpt-x', label: 'GPT X', reasoning: { optionId: 'effort', levels: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }], defaultLevel: 'medium' } },
    { model: 'gpt-y', label: 'GPT Y' },
  ],
}

import { CATEGORIES } from '../../src/model-select/types.js'

const LANES = ['claude', 'openrouter'] as const

describe('prefillTable', () => {
  it('fills every cell from the one provider T3 reports, with its first model and default reasoning level', () => {
    const { table, changed } = prefillTable([CODEX], DEFAULT_TABLE)
    for (const tier of CATEGORIES) for (const lane of LANES) expect(table[tier][lane]).toEqual({ instanceId: 'codex', model: 'gpt-x', options: [{ id: 'effort', value: 'medium' }] })
    expect(changed).toEqual(CATEGORIES.flatMap((tier) => LANES.map((lane) => `${tier}/${lane}`)))
  })

  it('leaves a model-less reasoning level out of a cell whose model lists none', () => {
    const only: ProviderInstance = { instanceId: 'plain', label: 'Plain', models: [{ model: 'm1', label: 'M1' }] }
    expect(prefillTable([only], DEFAULT_TABLE).table['daily-coding'].claude).toEqual({ instanceId: 'plain', model: 'm1' })
  })

  it('keeps the default cells T3 lists and replaces only the ones it does not', () => {
    const claudeAgent: ProviderInstance = {
      instanceId: 'claudeAgent',
      label: 'Claude',
      models: [
        { model: 'claude-sonnet-5-5', label: 'Sonnet', reasoning: { optionId: 'effort', levels: ['low', 'high', 'xhigh'].map((id) => ({ id, label: id })), defaultLevel: 'high' } },
        { model: 'claude-opus-5-5', label: 'Opus', reasoning: { optionId: 'effort', levels: ['low', 'high', 'xhigh'].map((id) => ({ id, label: id })), defaultLevel: 'high' } },
      ],
    }
    const { table, changed } = prefillTable([claudeAgent], DEFAULT_TABLE)
    expect(table['daily-coding'].claude).toEqual(DEFAULT_TABLE['daily-coding'].claude)
    expect(table.deep.claude).toEqual(DEFAULT_TABLE.deep.claude)
    expect(changed).toEqual(['menial/openrouter', 'daily-coding/openrouter', 'daily-general/openrouter', 'deep/openrouter'])
    expect(table.deep.openrouter).toEqual({ instanceId: 'claudeAgent', model: 'claude-sonnet-5-5', options: [{ id: 'effort', value: 'high' }] })
  })

  it('changes nothing when T3 reports no providers', () => {
    const { table, changed } = prefillTable([], DEFAULT_TABLE)
    expect(table).toEqual(DEFAULT_TABLE)
    expect(changed).toEqual([])
  })

  it('does not mutate the table it is given', () => {
    const before = structuredClone(DEFAULT_TABLE)
    prefillTable([CODEX], DEFAULT_TABLE)
    expect(DEFAULT_TABLE).toEqual(before)
  })
})
