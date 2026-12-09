// docketship#3835: the model of the escalated Fix. Default: the strongest Claude cell the table holds; `modelSelect.escalation` overrides it.
import { describe, expect, it } from 'vitest'
import { DEFAULT_TABLE, escalationCellOf, tableFor } from '../../src/model-select/table.js'
import { layerModelSelect } from '../../src/model-select/layer.js'
import { ModelSelectSchema } from '../../src/config/config.js'

describe('escalationCellOf', () => {
  it('defaults to the deep tier Claude cell, which the default table sets to Opus at xhigh', () => {
    expect(escalationCellOf(undefined)).toEqual(DEFAULT_TABLE.deep.claude)
    expect(escalationCellOf(undefined).model).toBe('claude-opus-5-5')
  })

  it('follows a config that replaces the deep Claude cell', () => {
    const cell = { instanceId: 'claudeAgent_b', model: 'claude-fable-5' }
    expect(escalationCellOf({ table: { deep: { claude: cell } } })).toEqual(cell)
    expect(tableFor({ table: { deep: { claude: cell } } }).deep.claude).toEqual(cell)
  })

  it('prefers an explicit escalation cell over the table', () => {
    const cell = { instanceId: 'claudeAgent', model: 'claude-fable-5', options: [{ id: 'effort', value: 'max' }] }
    expect(escalationCellOf({ escalation: cell, table: { deep: { claude: { instanceId: 'x', model: 'y' } } } })).toEqual(cell)
  })

  it('is kept by the config schema and by the Settings layering, the override winning', () => {
    const cell = { instanceId: 'claudeAgent', model: 'claude-fable-5' }
    expect(ModelSelectSchema.parse({ escalation: cell }).escalation).toEqual(cell)
    const over = { instanceId: 'claudeAgent_b', model: 'claude-opus-5-5' }
    expect(layerModelSelect({ escalation: cell }, { threshold: 50 })?.escalation).toEqual(cell)
    expect(layerModelSelect({ escalation: cell }, { escalation: over })?.escalation).toEqual(over)
  })
})
