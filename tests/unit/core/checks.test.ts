// docketship#1399: one isFailedConclusion and one rollupVerdict in core decide which check conclusions count as failed.
import { describe, expect, it } from 'vitest'
import { isFailedConclusion, rollupVerdict } from '../../../src/core/checks.js'

const FAILED = ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ERROR', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'STALE']
const NOT_FAILED = ['SUCCESS', 'NEUTRAL', 'SKIPPED', 'PENDING', 'EXPECTED', '']

describe('isFailedConclusion (#1399)', () => {
  it.each(FAILED)('%s is failed', (value) => {
    expect(isFailedConclusion(value)).toBe(true)
  })

  it.each(NOT_FAILED)('%j is not failed', (value) => {
    expect(isFailedConclusion(value)).toBe(false)
  })

  it('reads the lowercase conclusion of a REST check run or webhook the same way', () => {
    expect(isFailedConclusion('stale')).toBe(true)
    expect(isFailedConclusion('timed_out')).toBe(true)
    expect(isFailedConclusion('success')).toBe(false)
  })

  it('reads a missing conclusion as not failed', () => {
    expect(isFailedConclusion(null)).toBe(false)
    expect(isFailedConclusion(undefined)).toBe(false)
  })
})

describe('rollupVerdict (#1399)', () => {
  it('reads a rollup with no checks as none', () => {
    expect(rollupVerdict([])).toBe('none')
  })

  it('reads completed passing checks as success', () => {
    expect(rollupVerdict([{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { status: 'COMPLETED', conclusion: 'SKIPPED' }, { state: 'SUCCESS' }])).toBe('success')
  })

  it('reads an unfinished CheckRun and a PENDING or EXPECTED StatusContext as pending', () => {
    expect(rollupVerdict([{ status: 'IN_PROGRESS' }])).toBe('pending')
    expect(rollupVerdict([{ state: 'PENDING' }])).toBe('pending')
    expect(rollupVerdict([{ state: 'EXPECTED' }])).toBe('pending')
  })

  it.each(FAILED)('reads a CheckRun ending %s as failure', (conclusion) => {
    expect(rollupVerdict([{ status: 'COMPLETED', conclusion }])).toBe('failure')
  })

  it.each(['FAILURE', 'ERROR'])('reads a StatusContext in %s as failure', (state) => {
    expect(rollupVerdict([{ state }])).toBe('failure')
  })

  it('reads a failure beside a pending check as failure', () => {
    expect(rollupVerdict([{ status: 'IN_PROGRESS' }, { status: 'COMPLETED', conclusion: 'CANCELLED' }])).toBe('failure')
  })
})
