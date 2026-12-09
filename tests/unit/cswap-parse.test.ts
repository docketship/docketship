// FRAME-14 (#1728): parseCswapList reads `cswap list` into per-account usage with no email or org name.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseCswapList } from '../../src/tokens/cswap-parse.js'
import { accountKeyOf } from '../../src/tokens/account-key.js'

const NOW = new Date('2026-11-03T12:00:00.000Z')
const FIXTURE = readFileSync(new URL('../fixtures/cswap-list.txt', import.meta.url), 'utf8')
const REAL = readFileSync(new URL('../fixtures/claude-swap-list-real.txt', import.meta.url), 'utf8')
const DAY = 86_400_000
const HOUR = 3_600_000

describe('parseCswapList', () => {
  it('parses the fixture to three accounts, the third needing a login, last seen 2 days ago', () => {
    const accounts = parseCswapList(FIXTURE, NOW)
    expect(accounts.map((a) => a.index)).toEqual([1, 2, 3])
    expect(accounts[2]).toMatchObject({ needsLogin: true, fiveHourUsedPct: null, sevenDayUsedPct: null, resetAt: null, lastSeenAt: new Date(NOW.getTime() - 2 * 86_400_000).toISOString() })
    expect(accounts[0]?.needsLogin).toBe(false)
    expect(accounts[1]?.needsLogin).toBe(false)
  })

  it('reads 5h used 0 for an account with a 7d line and no 5h line', () => {
    const [one, two] = parseCswapList(FIXTURE, NOW)
    expect(one).toMatchObject({ fiveHourUsedPct: 0, sevenDayUsedPct: 22, resetAt: null })
    expect(two).toMatchObject({ fiveHourUsedPct: 45, sevenDayUsedPct: 47, resetAt: new Date(NOW.getTime() + 43 * 60_000).toISOString() })
  })

  it('reads null usage for an account with neither a 5h nor a 7d line, and no accounts for empty text', () => {
    expect(parseCswapList('Accounts:\n  1: a@b.c [O]\n', NOW)[0]).toMatchObject({ fiveHourUsedPct: null, sevenDayUsedPct: null })
    expect(parseCswapList('', NOW)).toEqual([])
  })

  it('carries no email or org string in the parsed objects', () => {
    expect(JSON.stringify(parseCswapList(FIXTURE, NOW))).not.toMatch(/@|Example Org/)
  })

  // #3313: the 7-day reset and the per-model lines.
  it('reads the 7d reset and one entry per model line, each with its used percent and reset', () => {
    const [one, two, three] = parseCswapList(FIXTURE, NOW)
    expect(one).toMatchObject({ sevenDayResetAt: new Date(NOW.getTime() + 3 * DAY + 15 * HOUR).toISOString(), models: [{ name: 'Fable', usedPct: 0, resetAt: new Date(NOW.getTime() + 3 * DAY + 15 * HOUR).toISOString() }] })
    expect(two).toMatchObject({ sevenDayResetAt: new Date(NOW.getTime() + DAY + 23 * HOUR).toISOString(), models: [{ name: 'Fable', usedPct: 0, resetAt: new Date(NOW.getTime() + DAY + 23 * HOUR).toISOString() }] })
    expect(three).toMatchObject({ sevenDayResetAt: null, models: [] })
  })

  it('does not read the 5h and 7d lines, or a `last seen` line, as a model', () => {
    for (const account of parseCswapList(FIXTURE, NOW)) expect(account.models.map((m) => m.name)).not.toContain('5h')
    expect(parseCswapList(REAL, NOW)[0]?.models).toEqual([])
    expect(parseCswapList(REAL, NOW)[1]?.models.map((m) => m.name)).toEqual(['Fable'])
  })

  it('reads a model line that has no `in` duration as a null reset', () => {
    const text = 'Accounts:\n  1: a@b.c [O]\n     ├ 7d:     22%   resets Nov 7 07:00\n     └ Opus:   5%\n'
    expect(parseCswapList(text, NOW)[0]).toMatchObject({ sevenDayResetAt: null, models: [{ name: 'Opus', usedPct: 5, resetAt: null }] })
  })

  it('gives each account a key from the injected keyOf and never stores the email', () => {
    const accounts = parseCswapList(REAL, NOW, (email) => accountKeyOf(email, 'salt-a'))
    expect(accounts.map((a) => a.key)).toEqual([accountKeyOf('a@example.com', 'salt-a'), accountKeyOf('b@example.com', 'salt-a')])
    expect(accounts[0]?.key).not.toBe(accounts[1]?.key)
    expect(JSON.stringify(accounts)).not.toMatch(/@|Example-org/)
  })

  it('leaves the key off when no keyOf is given', () => {
    expect(parseCswapList(FIXTURE, NOW).every((a) => a.key === undefined)).toBe(true)
  })
})
