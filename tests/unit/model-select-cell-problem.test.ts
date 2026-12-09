import { describe, expect, it } from 'vitest'
import { cellProblem } from '../../src/model-select/cell-problem.js'
import type { ProviderInstance } from '../../src/config/config.js'

const PROVIDERS: ProviderInstance[] = [
  {
    instanceId: 'claudeAgent_example-org',
    label: 'Personal',
    models: [{ model: 'claude-opus-5-5', label: 'Claude Opus 5.5', reasoning: { optionId: 'effort', levels: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] } }],
  },
  { instanceId: 'opencode', label: 'OpenCode', models: [{ model: 'openrouter/~z-ai/glm-latest', label: 'GLM Latest' }] },
]

describe('cellProblem', () => {
  it('passes a cell the catalog lists', () => {
    expect(cellProblem(PROVIDERS, { instanceId: 'claudeAgent_example-org', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'high' }] })).toBeNull()
  })

  it('passes anything when T3 lists no providers', () => {
    expect(cellProblem([], { instanceId: 'x', model: 'y' })).toBeNull()
  })

  it('names a provider T3 does not have ready, the ready ones, and what autostart does instead', () => {
    expect(cellProblem(PROVIDERS, { instanceId: 'claudeAgent', model: 'claude-opus-5-5' })).toBe(
      'T3 has no ready provider "claudeAgent" (ready: Personal, OpenCode), so autostart launches the repo-policy model instead. Pick a provider.',
    )
  })

  it('names the empty account map, not a missing provider, for an Any Claude subscription cell T3 does not offer', () => {
    expect(cellProblem(PROVIDERS, { instanceId: 'any-account', model: 'claude-opus-5-5' })).toBe(
      'Any Claude subscription is not offered: no claude-swap account maps to a ready T3 instance, so autostart launches the repo-policy model instead. Map each account email to its instance in modelSelect.accounts, or pick a provider.',
    )
  })

  it('names a model the provider does not list and how to add it', () => {
    expect(cellProblem(PROVIDERS, { instanceId: 'opencode', model: 'openrouter/z-ai/glm-5.3-flash' })).toBe(
      'T3’s OpenCode provider does not list openrouter/z-ai/glm-5.3-flash, so autostart launches the repo-policy model instead. Add the model to OpenCode in T3, or pick a listed model.',
    )
  })

  it('names a reasoning level the model does not offer and the levels it does', () => {
    expect(cellProblem(PROVIDERS, { instanceId: 'claudeAgent_example-org', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'xhigh' }] })).toBe(
      'Claude Opus 5.5 has no reasoning level "xhigh" (levels: low, high), so autostart launches the repo-policy model instead.',
    )
  })
})
