import { describe, expect, it } from 'vitest'
import { configBlockOf, configBlockedReason } from '../../src/core/config-block.js'

describe('configBlockOf', () => {
  it('parses the disabled-instance rejection T3 answers with', () => {
    expect(configBlockOf('Provider instance "claudeAgent_example-org" is disabled for project 43e16854-1c3e-4981-bb84-b68a6a369e71')).toEqual({
      instance: 'claudeAgent_example-org',
      project: '43e16854-1c3e-4981-bb84-b68a6a369e71',
    })
  })
  it('reads any other rejection, and no text, as not config-blocked', () => {
    expect(configBlockOf('T3 rejected the launch')).toBeNull()
    expect(configBlockOf('Provider instance "x" is enabled for project y')).toBeNull()
    expect(configBlockOf(null)).toBeNull()
    expect(configBlockOf(undefined)).toBeNull()
  })
  it('the shared reason names the instance and the project', () => {
    expect(configBlockedReason({ instance: 'claudeAgent_example-org', project: '43e16854' })).toBe(
      'provider instance "claudeAgent_example-org" is disabled for project 43e16854',
    )
  })
})
