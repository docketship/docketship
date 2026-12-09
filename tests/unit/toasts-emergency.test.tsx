// @vitest-environment jsdom
// docketship#5468: listed emergencies sit outside the three-toast limit, so routine toasts never evict them.
import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { PageHealth } from '../../src/core/page-rows-types.js'
import { buildToasts, connectionText, useToasts, type ToastInputs, type ToastSpec } from '../../src/page/toasts.js'
import { makeHealth } from '../helpers/page-row.js'

const NOW = '2026-12-01T12:00:00.000Z'
const base = ({ health, ...over }: Partial<Omit<ToastInputs, 'health'>> & { health?: Partial<PageHealth> } = {}): ToastInputs => ({
  health: makeHealth({ asOf: NOW, ...health }),
  connectionNotice: null,
  updaterProblem: null,
  error: null,
  notice: null,
  dismissError: () => undefined,
  dismissNotice: () => undefined,
  now: () => NOW,
  canTurnOff: false,
  ...over,
})
const api = { fixError: async () => ({ threadId: 't' }), setRepoEnabled: undefined }

describe('buildToasts emergency tags', () => {
  it('tags a build error, a lost hub, a refused token and a missing agent, and nothing else', () => {
    const tagged = (inputs: ToastInputs): Array<[string, string | undefined]> => buildToasts(inputs).map((t) => [t.key.split(':')[0]!, t.emergency])
    expect(tagged(base({ health: { buildError: 'tsc' } }))).toEqual([['build', 'build-error']])
    expect(tagged(base({ connectionNotice: connectionText({ state: 'reconnecting', heardAt: null }, () => NOW) }))).toEqual([['connection', 'hub-unreachable']])
    expect(tagged(base({ connectionNotice: connectionText({ state: 'refused', heardAt: null }, () => NOW) }))).toEqual([['connection', 'refused']])
    expect(tagged(base({ health: { t3: [{ kind: 'network', message: 'x' }] as unknown as PageHealth['t3'] } }))).toEqual([['no-agent', 'no-agent']])
    expect(tagged(base({ updaterProblem: 'u', error: 'e', notice: 'n', health: { github: { kind: 'auth' } as PageHealth['github'], down: [{ id: 't3', reason: 'x', since: NOW }] } })).filter(([, e]) => e !== undefined)).toEqual([])
  })
})

describe('useToasts keeps emergencies out of the three-toast limit', () => {
  const routine = (from: number, n: number): ToastSpec[] => Array.from({ length: n }, (_, i) => ({ key: `notice:${from + i}`, kind: 'notice' as const, text: `routine ${from + i}` }))
  const emergency = (kind: NonNullable<ToastSpec['emergency']>): ToastSpec => ({ key: `${kind}:x`, kind: 'error', text: kind, emergency: kind })

  it('shows the newest three routine toasts and every emergency, whatever order they arrive in', () => {
    const toasts = [emergency('build-error'), ...routine(0, 2), emergency('refused'), ...routine(2, 2), emergency('hub-unreachable')]
    const { result } = renderHook(() => useToasts(api, toasts))
    expect(result.current.shown.map((t) => t.text)).toEqual(['routine 1', 'routine 2', 'routine 3'])
    expect(result.current.emergencies.map((t) => t.emergency)).toEqual(['build-error', 'refused', 'hub-unreachable'])
  })

  it('does not evict a build error when four routine notices arrive after it', () => {
    const { result } = renderHook(() => useToasts(api, [emergency('build-error'), ...routine(0, 4)]))
    expect(result.current.emergencies.map((t) => t.text)).toEqual(['build-error'])
    expect(result.current.shown.map((t) => t.text)).toEqual(['routine 1', 'routine 2', 'routine 3'])
  })
})
