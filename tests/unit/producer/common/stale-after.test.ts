import { describe, expect, it } from 'vitest'

import { DEFAULT_STALE_AFTER_MS, parseEpicStaleAfter, parseStaleAfter } from '../../../../src/producer/common/stale-after.js'

const DAY = 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000

describe('parseEpicStaleAfter (INBOX-9 policy)', () => {
  it('reads <n>d and <n>h, defaults to 14d, and warns naming epic_stale_after for garbage', () => {
    const warnings: string[] = []
    expect(parseEpicStaleAfter('30d', (m) => warnings.push(m))).toBe(30 * DAY)
    expect(parseEpicStaleAfter(undefined, (m) => warnings.push(m))).toBe(14 * DAY)
    expect(warnings).toEqual([])
    expect(parseEpicStaleAfter('soon', (m) => warnings.push(m))).toBe(14 * DAY)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('epic_stale_after')
  })
})

describe('parseStaleAfter (INBOX-5 policy)', () => {
  it('reads <n>d and <n>h', () => {
    const warnings: string[] = []
    expect(parseStaleAfter('3d', (m) => warnings.push(m))).toBe(3 * DAY)
    expect(parseStaleAfter('14d', (m) => warnings.push(m))).toBe(14 * DAY)
    expect(parseStaleAfter('12h', (m) => warnings.push(m))).toBe(12 * HOUR)
    expect(warnings).toEqual([])
  })

  it('defaults to 3d without a warning when the registry key is absent', () => {
    const warnings: string[] = []
    expect(parseStaleAfter(undefined, (m) => warnings.push(m))).toBe(3 * DAY)
    expect(DEFAULT_STALE_AFTER_MS).toBe(3 * DAY)
    expect(warnings).toEqual([])
  })

  it('falls back to 3d and warns, naming the value, for garbage', () => {
    for (const bad of ['garbage', '3w', '-2d', '0d', '', 7, null]) {
      const warnings: string[] = []
      expect(parseStaleAfter(bad, (m) => warnings.push(m))).toBe(3 * DAY)
      expect(warnings, String(bad)).toHaveLength(1)
      expect(warnings[0]).toContain('stale_after')
    }
  })
})
