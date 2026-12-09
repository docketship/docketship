import { afterEach, describe, expect, it } from 'vitest'
import { FLUX_JOURNEY_REPOS, featureMapPathOf } from '../../src/verify/feature-entry.js'

// reqts/portable-loop.md O15: no repo name is built into `FLUX_JOURNEY_REPOS`; the process names its flux repos.
afterEach(() => FLUX_JOURNEY_REPOS.clear())

describe('FLUX_JOURNEY_REPOS', () => {
  it('holds no repo until the process adds one', () => {
    expect([...FLUX_JOURNEY_REPOS]).toEqual([])
  })

  it('reads every repo\'s map at verify/features while the set is empty', () => {
    expect(featureMapPathOf('example-org/example-app')).toBe('verify/features')
  })

  it('reads a listed repo\'s map under .ai/skills/verify-flux/features, in any case, and leaves other repos alone', () => {
    FLUX_JOURNEY_REPOS.add('example-org/flux')
    expect(featureMapPathOf('Example-Org/Flux')).toBe('.ai/skills/verify-flux/features')
    expect(featureMapPathOf('example-org/other')).toBe('verify/features')
  })

  it('reads a repo\'s journeys.features_dir before the flux set and the default', () => {
    FLUX_JOURNEY_REPOS.add('example-org/flux')
    expect(featureMapPathOf('example-org/flux', { featuresDir: 'e2e/features' })).toBe('e2e/features')
    expect(featureMapPathOf('example-org/other', { featuresDir: 'e2e/features' })).toBe('e2e/features')
  })

  it('falls back to the flux set and the default when journeys sets no features_dir', () => {
    FLUX_JOURNEY_REPOS.add('example-org/flux')
    expect(featureMapPathOf('example-org/flux', {})).toBe('.ai/skills/verify-flux/features')
    expect(featureMapPathOf('example-org/other', {})).toBe('verify/features')
  })
})
