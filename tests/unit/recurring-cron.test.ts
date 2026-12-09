// docketship#4090 (reqts/policy-guards.md, "Recurring stories"): `nextDue(cron, after)` is the next instant, in UTC, that a five-field cron matches strictly after `after`.
import { describe, expect, it } from 'vitest'
import { latestDue, nextDue, parseCron } from '../../src/core/recurring.ts'

const at = (iso: string): Date => new Date(iso)
const next = (cron: string, after: string): string => nextDue(cron, at(after)).toISOString()

describe('nextDue', () => {
  it.each([
    // week boundary: Monday 09:00 UTC, asked from the instant itself, a minute before it, a minute after it, and from a Sunday
    ['0 9 * * 1', '2026-11-23T09:00:00.000Z', '2026-11-30T09:00:00.000Z'],
    ['0 9 * * 1', '2026-11-23T08:59:00.000Z', '2026-11-23T09:00:00.000Z'],
    ['0 9 * * 1', '2026-11-23T09:01:00.000Z', '2026-11-30T09:00:00.000Z'],
    ['0 9 * * 1', '2026-11-29T23:59:00.000Z', '2026-11-30T09:00:00.000Z'],
    // month end and year end
    ['0 0 1 * *', '2026-01-31T12:00:00.000Z', '2026-02-01T00:00:00.000Z'],
    ['0 0 31 * *', '2026-04-30T00:00:00.000Z', '2026-05-31T00:00:00.000Z'],
    ['30 23 * * *', '2026-12-31T23:30:00.000Z', '2027-01-01T23:30:00.000Z'],
    // leap day: 2028 is the next leap year after 2026
    ['0 12 29 2 *', '2026-03-01T00:00:00.000Z', '2028-02-29T12:00:00.000Z'],
    ['0 12 29 2 *', '2028-02-29T12:00:00.000Z', '2032-02-29T12:00:00.000Z'],
    // lists, ranges and steps
    ['*/15 * * * *', '2026-11-24T10:07:00.000Z', '2026-11-24T10:15:00.000Z'],
    ['0 9 * * 1-5', '2026-11-27T09:00:00.000Z', '2026-11-30T09:00:00.000Z'],
    ['0 9,17 * * *', '2026-11-24T09:00:00.000Z', '2026-11-24T17:00:00.000Z'],
    // Sunday is 0 and 7
    ['0 9 * * 0', '2026-11-24T00:00:00.000Z', '2026-11-29T09:00:00.000Z'],
    ['0 9 * * 7', '2026-11-24T00:00:00.000Z', '2026-11-29T09:00:00.000Z'],
  ])('%s after %s is %s', (cron, after, expected) => {
    expect(next(cron, after)).toBe(expected)
  })

  it('ignores seconds and milliseconds of `after`', () => {
    expect(next('0 9 * * 1', '2026-11-23T08:59:59.999Z')).toBe('2026-11-23T09:00:00.000Z')
  })

  it('matches a day that is both a day-of-month and a weekday entry when either field matches (cron rule)', () => {
    // the 1st of the month or any Monday
    expect(next('0 0 1 * 1', '2026-11-24T00:00:00.000Z')).toBe('2026-11-30T00:00:00.000Z')
    expect(next('0 0 1 * 1', '2026-11-30T00:00:00.000Z')).toBe('2026-12-01T00:00:00.000Z')
  })
})

describe('parseCron', () => {
  it.each(['', '0 9 * *', '0 9 * * * *', '60 9 * * *', '0 24 * * *', '0 9 32 * *', '0 9 * 13 *', '0 9 * * 8', 'a b c d e', '*/0 * * * *', '5-1 * * * *', '@weekly'])('rejects %j', (cron) => {
    expect(() => parseCron(cron)).toThrow()
  })

  it('rejects a cron that never matches', () => {
    expect(() => nextDue('0 0 31 2 *', at('2026-01-01T00:00:00.000Z'))).toThrow(/never/)
  })
})

describe('latestDue', () => {
  it('is the newest instant after `after` up to and including `now`', () => {
    expect(latestDue('0 9 * * 1', at('2026-11-02T09:00:00.000Z'), at('2026-11-23T09:00:00.000Z'))?.toISOString()).toBe('2026-11-23T09:00:00.000Z')
    expect(latestDue('0 9 * * 1', at('2026-11-02T09:00:00.000Z'), at('2026-11-23T08:59:00.000Z'))?.toISOString()).toBe('2026-11-16T09:00:00.000Z')
  })

  it('is null when no instant fell in the window', () => {
    expect(latestDue('0 9 * * 1', at('2026-11-23T09:00:00.000Z'), at('2026-11-24T09:00:00.000Z'))).toBeNull()
  })
})
