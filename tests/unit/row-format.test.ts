import { describe, expect, it } from 'vitest'
import { isWebUrl } from '../../src/page/row-format.js'

// The PageRow helpers (rowTone, noteOf, idLabel, ...) are tested in page-row-format.test.ts. This file holds the helper that
// predates story #315 and survives it unchanged.

describe('isWebUrl', () => {
  it('is true for an http or https link and false for a t3code deep link', () => {
    expect(isWebUrl('https://claude.ai/code/session_01abc')).toBe(true)
    expect(isWebUrl('http://localhost:3773/x')).toBe(true)
    expect(isWebUrl('t3code://threads/env/t-1')).toBe(false)
  })
})
