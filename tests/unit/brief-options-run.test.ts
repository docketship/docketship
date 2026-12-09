// The owner, 2026-11-23: a card with a Run step shows the steps, so the option that means "run it" does not render as a second button that answers the thread.
import { describe, expect, it } from 'vitest'
import { withoutRunOption, type BriefQuestion } from '../../src/core/brief-options.js'

const q = (...choices: Array<[string, boolean?]>): BriefQuestion => ({ header: null, choices: choices.map(([label, recommended]) => ({ label, outcome: `${label} outcome`, ...(recommended === true ? { recommended } : {}) })) })

describe('withoutRunOption', () => {
  it('drops the recommended choice of the first question', () => {
    const out = withoutRunOption([q(['Write the key now', true], ['Not now'])])
    expect(out).toHaveLength(1)
    expect(out[0]!.choices.map((c) => c.label)).toEqual(['Not now'])
  })

  it('leaves a first question with no recommended choice alone', () => {
    const input = [q(['Yes'], ['No'])]
    expect(withoutRunOption(input)).toEqual(input)
  })

  it('leaves later questions alone', () => {
    const second = q(['Keep', true], ['Drop'])
    const out = withoutRunOption([q(['Run it', true], ['Skip']), second])
    expect(out[1]).toEqual(second)
  })

  it('drops a first question left with no choices', () => {
    const second = q(['Keep', true], ['Drop'])
    expect(withoutRunOption([q(['Run it', true]), second])).toEqual([second])
  })

  it('does not mutate its input', () => {
    const input = [q(['Run it', true], ['Skip'])]
    withoutRunOption(input)
    expect(input[0]!.choices).toHaveLength(2)
  })
})
