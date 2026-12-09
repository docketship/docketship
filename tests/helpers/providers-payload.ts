import type { ProvidersPayload } from '../../src/page/provider-pref.js'

export const providersPayload: ProvidersPayload = {
  providers: [
    { instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'sonnet-5', label: 'sonnet-5' }] },
    { instanceId: 'fable', label: 'Fable', models: [{ model: 'fable-5.1', label: 'fable-5.1' }] },
  ],
  runtimeModes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'],
  defaults: { modelSelection: { instanceId: 'claudeAgent', model: 'sonnet-5' }, runtimeMode: 'approval-required' },
}
