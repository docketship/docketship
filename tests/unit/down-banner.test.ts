// docketship#5126: the down banner names the state store and the relay in words, not by dependency id.
import { describe, expect, it } from 'vitest'
import { buildToasts, downDependencies } from '../../src/page/toasts.js'
import { emptyHealth } from '../../src/page/page-state.js'

const down = (id: string, reason: string) => ({ id, reason, since: '2026-12-03T10:00:00.000Z' })

describe('downDependencies (#5126)', () => {
  it('maps store to "state store" and relay to "relay"', () => {
    expect(downDependencies([down('store', 'disk I/O error'), down('relay', 'connection closed')])).toEqual([
      { label: 'state store', reason: 'disk I/O error' },
      { label: 'relay', reason: 'connection closed' },
    ])
  })

  it('keeps the labels of the other dependencies', () => {
    expect(downDependencies([down('t3', 'x'), down('github', 'y'), down('peer', 'z')]).map((d) => d.label)).toEqual(['T3', 'GitHub', 'peer bridge'])
  })

  it('prints "Down: state store, relay" in the banner', () => {
    const toasts = buildToasts({
      health: { ...emptyHealth(), down: [down('store', 'disk I/O error'), down('relay', 'connection closed')] },
      connectionNotice: null,
      updaterProblem: null,
      error: null,
      notice: null,
      dismissError: () => undefined,
      dismissNotice: () => undefined,
      now: () => '2026-12-03T10:05:00.000Z',
      canTurnOff: false,
    })
    expect(toasts.map((t) => t.text)).toContain('Down: state store, relay. Rows and automation that need them wait.')
  })
})
