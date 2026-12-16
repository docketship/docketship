// REGEX-248: the corpus for src/core/legacy-claims.ts, which scripts/lint-regex-baseline.json allowlists. A line the patterns read must give its claim, and a look-alike must give none.
import { describe, expect, it } from 'vitest'
import { legacyClaimOf } from '../../../src/core/legacy-claims.js'

describe('positive: output lines that state a claim', () => {
  const FAILED: ReadonlyArray<readonly [string, number]> = [
    ['      Tests  3 failed | 4 passed (7)', 3],
    ['3 failed in 0.12s', 3],
    ['5 passed, 2 failed', 2],
    ['Tests: 10 failed', 10],
    ['2 failed (1.2s)', 2],
    ['1 failed;', 1],
    ['Test Files  1 failed | 9 passed', 1],
  ]
  for (const [line, failed] of FAILED) it(`tests-failed: ${line.trim()}`, () => expect(legacyClaimOf(line)).toEqual({ kind: 'tests-failed', failed }))

  it('command-missing: the pnpm exec line names the command', () => {
    expect(legacyClaimOf(' ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL  Command "vitest" not found')).toEqual({ kind: 'command-missing', command: 'vitest' })
    expect(legacyClaimOf('Command "tsc" not found')).toEqual({ kind: 'command-missing', command: 'tsc' })
  })

  it('command-missing: the error code alone names no command', () => {
    expect(legacyClaimOf('ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL')).toEqual({ kind: 'command-missing', command: null })
  })
})

describe('negative: look-alikes that state no claim', () => {
  const LOOK_ALIKES = [
    '0 failed',
    '0 failed, 5 passed',
    'names the 2 failed checks',
    'no failed tests',
    '3 failed tests were rerun',
    '1.5 failed in 2s',
    '0.5 failed',
    'console.log("3 failed")',
    'expected "3 failed" to equal "0 failed"',
    "it('reports 3 failed')",
    'say "5 passed, 3 failed"',
    'Command not found',
    'Command "x" was not found',
    'command "x" not found in the index',
    'ERR_PNPM_OTHER_FAIL',
    '3failed',
    '',
  ]
  for (const line of LOOK_ALIKES) it(`no claim: ${line === '' ? '(empty line)' : line}`, () => expect(legacyClaimOf(line)).toBeNull())
})
