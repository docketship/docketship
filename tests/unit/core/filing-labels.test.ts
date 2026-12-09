import { describe, expect, it } from 'vitest'
import { MECHANICAL_KINDS, filingLabels } from '../../../src/core/filing-labels.js'

describe('filingLabels (#1689)', () => {
  it.each(MECHANICAL_KINDS)('%s in a risk low repo is filed approved with its origin label', (finding) => {
    expect(filingLabels({ finding, risk: 'low' })).toEqual(['approved', `mechanical/${finding}`])
  })

  it.each(['some', 'high', undefined])('a mechanical finding in a risk %s repo is filed without approved', (risk) => {
    expect(filingLabels({ finding: 'red-check', risk })).toEqual(['mechanical/red-check'])
  })
})
