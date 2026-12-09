// docketship#1927: only the newest run per check name counts in a verdict.
import { describe, expect, it } from 'vitest'
import { collapseContexts } from '../../../src/core/checks.js'

const run = (name: string, conclusion: string | null, startedAt: string | null, completedAt: string | null = null) => ({ __typename: 'CheckRun', name, conclusion, startedAt, completedAt })

describe('collapseContexts (#1927)', () => {
  it('keeps the later-started run whatever the listed order', () => {
    const failed = run('test', 'FAILURE', '2026-11-01T10:00:00Z', '2026-11-01T10:05:00Z')
    const passed = run('test', 'SUCCESS', '2026-11-01T11:00:00Z', '2026-11-01T11:05:00Z')
    expect(collapseContexts([failed, passed])).toEqual([passed])
    expect(collapseContexts([passed, failed])).toEqual([passed])
  })
  it('breaks a startedAt tie by completedAt, then keeps the first listed', () => {
    const early = run('test', 'FAILURE', '2026-11-01T10:00:00Z', '2026-11-01T10:05:00Z')
    const late = run('test', 'SUCCESS', '2026-11-01T10:00:00Z', '2026-11-01T10:09:00Z')
    expect(collapseContexts([early, late])).toEqual([late])
    const twin = run('test', 'SUCCESS', '2026-11-01T10:00:00Z', '2026-11-01T10:05:00Z')
    expect(collapseContexts([early, twin])).toEqual([early])
  })
  it('counts an unfinished run with no start as newer than a finished one', () => {
    const done = run('test', 'FAILURE', '2026-11-01T10:00:00Z', '2026-11-01T10:05:00Z')
    const queued = run('test', null, null)
    expect(collapseContexts([done, queued])).toEqual([queued])
  })
  it('keys a StatusContext apart from a CheckRun of the same name and orders it by createdAt', () => {
    const check = run('ci', 'FAILURE', '2026-11-01T10:00:00Z')
    const oldStatus = { __typename: 'StatusContext', context: 'ci', state: 'FAILURE', createdAt: '2026-11-01T09:00:00Z' }
    const newStatus = { __typename: 'StatusContext', context: 'ci', state: 'SUCCESS', createdAt: '2026-11-01T12:00:00Z' }
    expect(collapseContexts([check, oldStatus, newStatus])).toEqual([check, newStatus])
  })
  it('keeps contexts with no name and different names', () => {
    const a = run('a', 'FAILURE', '2026-11-01T10:00:00Z')
    const b = run('b', 'SUCCESS', '2026-11-01T10:00:00Z')
    const anon = { __typename: 'CheckRun', conclusion: 'SUCCESS' }
    expect(collapseContexts([a, b, anon, anon])).toEqual([a, b, anon, anon])
  })
})

describe('collapseContexts and the ignored checks (2026-11-16)', () => {
  it('drops clean-mac, which fails on every PR and is not required, so no reader counts it', () => {
    const gate = run('gate', 'SUCCESS', '2026-11-16T10:00:00Z')
    expect(collapseContexts([gate, run('clean-mac', 'FAILURE', '2026-11-16T10:00:00Z')])).toEqual([gate])
    expect(collapseContexts([{ __typename: 'StatusContext', context: 'clean-mac', state: 'FAILURE', createdAt: '2026-11-16T10:00:00Z' }])).toEqual([])
  })
})
