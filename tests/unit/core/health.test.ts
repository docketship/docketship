import { describe, expect, it } from 'vitest'
import { createHealth } from '../../../src/core/health.js'

const T0 = new Date('2026-10-29T10:00:00.000Z')
const T1 = new Date('2026-10-29T10:05:00.000Z')

describe('createHealth', () => {
  it('reads an unwritten dependency as up', () => {
    const health = createHealth(() => T0)
    expect(health.status('t3')).toBe('up')
    expect(health.entries()).toEqual([])
  })

  it('records status, reason and since for each of t3, github, store, peer and env:<id>', () => {
    const health = createHealth(() => T0)
    health.set('t3', 'down', 'connect ECONNREFUSED')
    health.set('github', 'degraded', 'rate limited')
    health.set('store', 'down', '[redis] main connection error')
    health.set('peer', 'degraded', 'stale')
    health.set('env:beta', 'down', 'HTTP 502')
    expect(health.entries()).toEqual([
      { id: 't3', status: 'down', since: T0.toISOString(), reason: 'connect ECONNREFUSED' },
      { id: 'github', status: 'degraded', since: T0.toISOString(), reason: 'rate limited' },
      { id: 'store', status: 'down', since: T0.toISOString(), reason: '[redis] main connection error' },
      { id: 'peer', status: 'degraded', since: T0.toISOString(), reason: 'stale' },
      { id: 'env:beta', status: 'down', since: T0.toISOString(), reason: 'HTTP 502' },
    ])
  })

  it('keeps since while the status stays the same and moves it when the status changes', () => {
    let now = T0
    const health = createHealth(() => now)
    health.set('t3', 'down', 'first')
    now = T1
    health.set('t3', 'down', 'second')
    expect(health.entries()[0]).toMatchObject({ since: T0.toISOString(), reason: 'second' })
    health.set('t3', 'up')
    expect(health.entries()[0]).toMatchObject({ status: 'up', since: T1.toISOString(), reason: null })
  })

  it('lists only the down dependencies in down()', () => {
    const health = createHealth(() => T0)
    health.set('t3', 'up')
    health.set('github', 'degraded', 'rate limited')
    health.set('store', 'down', 'gone')
    expect(health.down().map((e) => e.id)).toEqual(['store'])
  })

  it('notifies a listener when a status changes and not when it repeats', () => {
    const health = createHealth(() => T0)
    let calls = 0
    health.onChange(() => (calls += 1))
    health.set('t3', 'down', 'a')
    health.set('t3', 'down', 'b')
    health.set('t3', 'up')
    expect(calls).toBe(2)
  })
})

