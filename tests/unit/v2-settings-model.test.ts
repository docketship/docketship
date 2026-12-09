// docketship v2 Settings (reqts/v2-subpages.md, S5): the status line's "need a look" list and the ceiling's wording.
import { describe, expect, it } from 'vitest'
import type { PolicyCeilingView } from '../../src/page/settings-types.js'
import { toLimitsDraft } from '../../src/page/settings-limits-card.js'
import { attentionItems, cappedKeys, cappedCount, gateText, limitsProblems, signedInText, thresholdProblem, totalColumnLabel } from '../../src/page/v2/settings-v2-model.js'

const view = (capped: boolean): PolicyCeilingView => ({
  ceiling: { auto_merge: true, risk: 'some' },
  repos: [
    { repo: 'a/a', declared: { auto_merge: true, risk: 'low' }, effective: { auto_merge: true, risk: capped ? 'some' : 'low' }, capped },
    { repo: 'b/b', declared: { auto_merge: false, risk: 'some' }, effective: { auto_merge: false, risk: 'some' }, capped: false },
  ],
})

describe('attentionItems', () => {
  it('names a hub with no hub.origin and a ceiling that caps a repo', () => {
    expect(attentionItems({ count: 0, configured: false }, view(true))).toEqual(['passkeys (hub.origin unset)', 'policy ceiling caps 1 repo'])
  })
  it('is empty while passkeys are configured and no repo is capped, or neither read arrived', () => {
    expect(attentionItems({ count: 1, configured: true }, view(false))).toEqual([])
    expect(attentionItems(null, null)).toEqual([])
  })
  it('counts several capped repos in the plural', () => {
    const two = view(true)
    two.repos[1] = { ...two.repos[1]!, capped: true }
    expect(attentionItems(null, two)).toEqual(['policy ceiling caps 2 repos'])
    expect(cappedCount(two)).toBe(2)
  })
})

describe('ceiling wording', () => {
  it('writes a gate as auto_merge and risk, and names the capped keys', () => {
    const row = view(true).repos[0]!
    expect(gateText(row.declared)).toBe('auto_merge true, risk low')
    expect(cappedKeys(row)).toBe('risk')
  })
})

describe('signedInText', () => {
  it('names the login, or says there is none', () => {
    expect(signedInText({ login: 'octo', role: 'maintainer' })).toBe('signed in as octo')
    expect(signedInText({ login: null, role: 'guest' })).toBe('no login')
    expect(signedInText(null)).toBe('')
  })
})

describe('thresholdProblem (#5463)', () => {
  it('accepts a number from 0 to 100, ends included', () => {
    for (const text of ['0', '70', '100', ' 55.5 ']) expect(thresholdProblem(text)).toBeNull()
  })
  it('refuses a blank, non-numeric, negative or over-100 entry with a sentence naming the range', () => {
    for (const text of ['', '   ', 'abc', '-1', '100.5', '101', 'Infinity']) expect(thresholdProblem(text)).toBe('Enter a number from 0 to 100.')
  })
})

describe('limitsProblems (#5463)', () => {
  const blank = toLimitsDraft({})
  it('is empty for a blank draft and for values inside every range', () => {
    expect(limitsProblems(blank)).toEqual({})
    expect(limitsProblems({ ...blank, machineThreads: '7', machineHourly: '0', machineLoad: '0.5', machineAdmitBusy: '1', parkAfter: '0', totalThreads: '12' })).toEqual({})
  })
  it('names each bad field with its own range', () => {
    const problems = limitsProblems({ ...blank, machineThreads: '0', totalHourly: '-2', machineLoad: '0', machineAdmitBusy: '1.5', parkAfter: '2.5', machineMinFreeGb: 'abc' })
    expect(problems).toEqual({
      machineThreads: 'Enter a whole number, 1 or more.',
      totalHourly: 'Enter a whole number, 0 or more.',
      machineLoad: 'Enter a number, 0.1 or more.',
      machineAdmitBusy: 'Enter a number from 0.01 to 1.',
      parkAfter: 'Enter a whole number, 0 or more.',
      machineMinFreeGb: 'Enter a number, 0 or more.',
    })
  })
})

describe('totalColumnLabel (#5463)', () => {
  it('names the machine count the totals cover', () => {
    expect(totalColumnLabel(2)).toBe('BOTH MACHINES')
    expect(totalColumnLabel(3)).toBe('ALL 3 MACHINES')
    expect(totalColumnLabel(1)).toBe('THIS MACHINE ONLY')
    expect(totalColumnLabel(undefined)).toBe('THIS MACHINE ONLY')
  })
})
