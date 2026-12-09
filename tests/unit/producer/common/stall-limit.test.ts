import { describe, expect, it } from 'vitest'

import { DEFAULT_STALL_LIMIT_MIN, parseStallLimit } from '../../../../src/producer/common/stall-limit.js'

describe('parseStallLimit (CONFIG-5 policy)', () => {
  it('reads <n>m as minutes and defaults to 30 without a warning when absent', () => {
    const warnings: string[] = []
    expect(parseStallLimit('45m', (m) => warnings.push(m))).toBe(45)
    expect(parseStallLimit(undefined, (m) => warnings.push(m))).toBe(DEFAULT_STALL_LIMIT_MIN)
    expect(DEFAULT_STALL_LIMIT_MIN).toBe(30)
    expect(warnings).toEqual([])
  })

  it('warns naming stall_limit and reads 30 for a value that is not <n>m', () => {
    const warnings: string[] = []
    for (const bad of ['soon', '0m', '2h', 45]) expect(parseStallLimit(bad, (m) => warnings.push(m))).toBe(30)
    expect(warnings).toHaveLength(4)
    expect(warnings[0]).toContain('stall_limit')
  })
})
