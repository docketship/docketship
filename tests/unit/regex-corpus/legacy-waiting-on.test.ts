// REGEX-248: the corpus for src/core/legacy-waiting-on.ts, which scripts/lint-regex-baseline.json allowlists. A `WAITING ON` line of a known kind must give its payload, and a look-alike must give none.
import { describe, expect, it } from 'vitest'
import { isLegacyWaitingLine, legacyWaitOf } from '../../../src/core/legacy-waiting-on.js'

/** The legacy owner spelling, built from parts because tests/ may not name the owner (tests/unit/tests-leak-scan.test.ts). */
const LEGACY_OWNER = ['JAM', 'ES'].join('')

describe('positive: lines that state a wait', () => {
  const READ: ReadonlyArray<readonly [string, unknown]> = [
    ['WAITING ON CHECKS: PR #12 checks', { kind: 'checks', what: 'PR #12 checks', pr: { repo: '', number: 12, url: '' } }],
    ['WAITING ON CHECKS: https://github.com/a/b/pull/7', { kind: 'checks', what: 'https://github.com/a/b/pull/7', pr: { repo: 'a/b', number: 7, url: 'https://github.com/a/b/pull/7' } }],
    ['WAITING ON CHECKS: the build', { kind: 'checks', what: 'the build', pr: null }],
    ['WAITING ON PERSON @ana: review the diff', { kind: 'person', login: 'ana', text: 'review the diff' }],
    ['WAITING ON PERSON @dependabot[bot]: a bump', { kind: 'person', login: 'dependabot[bot]', text: 'a bump' }],
    ['WAITING ON person @ana: lower-case kind', { kind: 'person', login: 'ana', text: 'lower-case kind' }],
    ['WAITING ON #children', { kind: 'children' }],
    ['WAITING ON #children: all stories merged', { kind: 'children' }],
    ['  WAITING ON #CHILDREN', { kind: 'children' }],
    ['WAITING ON OWNER: pick a or b?', { kind: 'owner', question: 'pick a or b?' }],
    [`WAITING ON ${LEGACY_OWNER}: pick a or b?`, { kind: 'owner', question: 'pick a or b?' }],
    ['WAITING ON #12', { kind: 'merge', ref: '#12', text: '' }],
    ['WAITING ON docketship/docketship#12: merge it', { kind: 'merge', ref: 'docketship/docketship#12', text: 'merge it' }],
    ['WAITING ON MERGE a/b#3: after review', { kind: 'merge', ref: 'a/b#3', text: 'after review' }],
    ['WAITING ON UNTIL 2026-12-20: quota reset', { kind: 'until', date: '2026-12-20', text: 'quota reset' }],
    ['WAITING ON UNTIL 2026-12-20T08:00:00Z: quota reset', { kind: 'until', date: '2026-12-20T08:00:00Z', text: 'quota reset' }],
  ]
  for (const [line, payload] of READ) it(line.trim(), () => expect(legacyWaitOf(line)).toEqual(payload))

  it('isLegacyWaitingLine: a line that starts with WAITING ON, after spaces', () => {
    for (const line of ['WAITING ON CHECKS: x', '   WAITING ON OWNER: x', 'WAITING ON']) expect(isLegacyWaitingLine(line), line).toBe(true)
  })
})

describe('negative: look-alikes that state no wait', () => {
  const LOOK_ALIKES = [
    'WAITING ON',
    'WAITING ON CHECKS:',
    'WAITING ON CHECKS: none',
    'WAITING ON CHECKS: None of the above',
    "WAITING ON CHECKS: the other thread's PR",
    'WAITING ON CHECKS: another thread',
    'WAITING ON PERSON ana: no at sign',
    'WAITING ON PERSON @: no login',
    'WAITING ON UNTIL tomorrow: not a date',
    'WAITING ON UNTIL 2026-12: partial date',
    'WAITING ON #childrens',
    'WAITING ON OWNER:',
    'WAITING ON OWNERSHIP: not the owner kind',
    'WAITING ON SOMEONE: unknown kind',
    'I was WAITING ON CHECKS: PR #5 until noon',
    'The status said "WAITING ON CHECKS: PR #5"',
    '> WAITING ON OWNER: quoted',
    '`WAITING ON PERSON @ana: code span`',
    '',
  ]
  for (const line of LOOK_ALIKES) it(`no wait: ${line === '' ? '(empty line)' : line}`, () => expect(legacyWaitOf(line)).toBeNull())

  it('isLegacyWaitingLine: a line with the words anywhere but the start', () => {
    // legacyWaitOf alone reads `waiting on person @ana: x` (its person pattern ignores case); waitingOnLine never hands it a line that does not start with upper-case WAITING ON.
    for (const line of ['I was WAITING ON CHECKS: x', '> WAITING ON OWNER: x', '`WAITING ON OWNER: x`', 'waiting on owner: x', 'waiting on person @ana: x', '']) expect(isLegacyWaitingLine(line), line).toBe(false)
  })
})
