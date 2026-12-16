// REGEX-245: done-check reads what a command prints as a typed claim. A `<!-- docketship:claim {...} -->` marker and the legacy printed lines give the same claim and the same verdict.
import { describe, expect, it } from 'vitest'
import { claimOf, outputHasClaim } from '../../../src/core/done-check-claim.js'
import { createPrintedCheck } from '../../../src/core/printed-claim.js'

const marker = (payload: unknown): string => `<!-- docketship:claim ${JSON.stringify(payload)} -->`

describe('claimOf: a Zod-valid payload and the legacy line give the same claim', () => {
  it('tests-failed: the marker and a vitest, pytest or pnpm summary line', () => {
    const expected = { kind: 'tests-failed', failed: 3 }
    for (const line of [marker(expected), '      Tests  3 failed | 4 passed (7)', '3 failed in 0.12s', '5 passed, 3 failed']) expect(claimOf(line), line).toEqual(expected)
  })

  it('command-missing: the marker, ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL and Command "x" not found', () => {
    expect(claimOf(marker({ kind: 'command-missing', command: 'vitest' }))).toEqual({ kind: 'command-missing', command: 'vitest' })
    expect(claimOf(' ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL  Command "vitest" not found')).toEqual({ kind: 'command-missing', command: 'vitest' })
    expect(claimOf('Command "x" not found')).toEqual({ kind: 'command-missing', command: 'x' })
    expect(claimOf('ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL')).toEqual({ kind: 'command-missing', command: null })
  })

  it('a line that only mentions a failure count yields no claim', () => {
    for (const line of ['console.log("3 failed")', 'expected "3 failed" to equal "0 failed"', 'names the 2 failed checks', "it('reports 3 failed')", '0 failed', 'Command not found', '']) expect(claimOf(line), line).toBeNull()
  })

  it('a marker that fails its schema yields no claim, and its JSON is not read as a legacy line', () => {
    for (const bad of [marker({ kind: 'tests-failed', failed: 0 }), marker({ kind: 'tests-failed', failed: -2 }), marker({ kind: 'tests-failed', failed: 1.5 }), marker({ kind: 'unknown' }), '<!-- docketship:claim not json -->', '<!-- docketship:claim -->']) expect(claimOf(bad), bad).toBeNull()
  })
})

describe('createPrintedCheck: a marker line gives the verdict a legacy summary gives', () => {
  const verdict = (claim: string, lines: string[]): { holds: boolean; contradiction: string | null } => {
    const check = createPrintedCheck(claim)
    for (const line of lines) check.see(line)
    return { holds: check.holds(), contradiction: check.contradiction() === null ? null : 'contradicted' }
  }

  it('a claim of 0 failed is contradicted by a marker and by a summary line alike', () => {
    expect(verdict('0 failed, 5 passed', [marker({ kind: 'tests-failed', failed: 2 }), '5 passed'])).toEqual({ holds: false, contradiction: 'contradicted' })
    expect(verdict('0 failed, 5 passed', ['Tests  2 failed | 5 passed', '5 passed'])).toEqual({ holds: false, contradiction: 'contradicted' })
  })

  it('a quoted 3 failed is no contradiction', () => {
    expect(verdict('0 failed, 5 passed', ['assert msg: "3 failed"', '5 passed'])).toEqual({ holds: true, contradiction: null })
  })
})

describe('outputHasClaim: the unrunnable-checkout test reads the whole output', () => {
  it('finds command-missing on any line, marker or legacy', () => {
    expect(outputHasClaim('a\n ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL  Command "vitest" not found\nb', 'command-missing')).toBe(true)
    expect(outputHasClaim(`a\n${marker({ kind: 'command-missing', command: 'tsc' })}`, 'command-missing')).toBe(true)
    expect(outputHasClaim('a\nTests  1 failed', 'command-missing')).toBe(false)
  })
})
