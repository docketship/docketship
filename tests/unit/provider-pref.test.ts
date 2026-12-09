import { describe, expect, it } from 'vitest'
import {
  clearModelSelection,
  loadModelSelection,
  loadRuntimeMode,
  RUNTIME_MODE_LABELS,
  saveModelSelection,
  saveRuntimeMode,
  type ProvidersPayload } from '../../src/page/provider-pref.js'









import { memoryStorage } from '../helpers/memory-storage.js'

const fixture: ProvidersPayload = {
  providers: [
    { instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'sonnet-5', label: 'sonnet-5' }] },
    { instanceId: 'fable', label: 'Fable', models: [{ model: 'fable-5.1', label: 'fable-5.1' }] },
  ],
  runtimeModes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'],
  defaults: { modelSelection: { instanceId: 'claudeAgent', model: 'sonnet-5' }, runtimeMode: 'approval-required' },
}

describe('provider-pref', () => {
  it('returns null with no stored value, so a Start sends no model (#96)', () => {
    expect(loadModelSelection(memoryStorage(), fixture)).toBeNull()
  })

  it('round-trips a stored modelSelection that still names a real provider+model', () => {
    const storage = memoryStorage()
    saveModelSelection(storage, { instanceId: 'fable', model: 'fable-5.1' })
    expect(loadModelSelection(storage, fixture)).toEqual({ instanceId: 'fable', model: 'fable-5.1' })
  })

  it('returns null when the stored provider instance no longer exists', () => {
    const storage = memoryStorage()
    saveModelSelection(storage, { instanceId: 'retired', model: 'old-model' })
    expect(loadModelSelection(storage, fixture)).toBeNull()
  })

  it('returns null when the stored value fails to parse', () => {
    const storage = memoryStorage()
    storage.setItem('picker.modelSelection', 'not json')
    expect(loadModelSelection(storage, fixture)).toBeNull()
  })

  it('clearModelSelection makes a saved choice load as null again (#96)', () => {
    const storage = memoryStorage()
    saveModelSelection(storage, { instanceId: 'fable', model: 'fable-5.1' })
    clearModelSelection(storage)
    expect(loadModelSelection(storage, fixture)).toBeNull()
  })

  it('defaults to the config runtimeMode with no stored value', () => {
    expect(loadRuntimeMode(memoryStorage(), fixture)).toBe('approval-required')
  })

  it('round-trips a stored runtimeMode that is still a valid mode', () => {
    const storage = memoryStorage()
    saveRuntimeMode(storage, 'full-access')
    expect(loadRuntimeMode(storage, fixture)).toBe('full-access')
  })

  it('falls back to the config default when the stored runtimeMode is no longer valid', () => {
    const storage = memoryStorage()
    saveRuntimeMode(storage, 'full-access')
    const narrowed: ProvidersPayload = { ...fixture, runtimeModes: ['approval-required', 'auto'] }
    expect(loadRuntimeMode(storage, narrowed)).toBe(narrowed.defaults.runtimeMode)
  })

  it('labels every runtime mode Ask/Edits/Auto/Full', () => {
    expect(RUNTIME_MODE_LABELS['approval-required']).toBe('Ask')
    expect(RUNTIME_MODE_LABELS['auto-accept-edits']).toBe('Edits')
    expect(RUNTIME_MODE_LABELS.auto).toBe('Auto')
    expect(RUNTIME_MODE_LABELS['full-access']).toBe('Full')
  })

})
