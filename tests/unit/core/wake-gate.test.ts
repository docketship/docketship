import { describe, expect, it } from 'vitest'
import { nextActor, nudgeFingerprintOfValue, pickWakeRepeats, progressFingerprint, wakeVerdict, type NextActor } from '../../../src/core/wake-gate.js'
import type { AutomationRecord, Facts, PrSnapshot } from '../../../src/core/model.js'
import { issueFacts } from '../../helpers/core-row-source.js'

const pr = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  key: 'pr:o/r#12', repo: 'o/r', number: 12, title: 't', url: 'u', isDraft: false, checks: 'failure', mergeable: 'MERGEABLE', reviewDecision: null,
  headRef: 'b', baseRef: 'develop', headSha: 'sha-1', labels: [], createdAt: '2026-10-01T00:00:00Z', body: '', files: [], filesTruncated: false,
  closes: ['story:o/r#1'], reviewedSha: null, failingChecks: [{ name: 'build', signature: 'FAILURE' }], ...over,
})
const issue = (over: Parameters<typeof issueFacts>[2] = {}) => issueFacts('o/r', 1, over)

describe('wakeVerdict', () => {
  const table: Array<[boolean, NextActor, 'send' | 'skip']> = [
    [true, 'agent', 'send'],
    [true, 'person', 'skip'],
    [true, 'nobody', 'skip'],
    [false, 'agent', 'skip'],
    [false, 'person', 'skip'],
    [false, 'nobody', 'skip'],
  ]
  it.each(table)('fingerprint changed=%s, next actor=%s -> %s', (changed, actor, verdict) => {
    expect(wakeVerdict(changed, actor)).toBe(verdict)
  })
})

describe('progressFingerprint', () => {
  const base = progressFingerprint(pr(), issue())

  it('is stable for the same inputs, whatever the order of the failing checks', () => {
    const two = [{ name: 'build', signature: 'FAILURE' }, { name: 'lint', signature: 'TIMED_OUT' }]
    expect(progressFingerprint(pr({ failingChecks: two }), issue())).toBe(progressFingerprint(pr({ failingChecks: [...two].reverse() }), issue()))
    expect(progressFingerprint(pr(), issue())).toBe(base)
  })

  it('changes with the head sha', () => {
    expect(progressFingerprint(pr({ headSha: 'sha-2' }), issue())).not.toBe(base)
  })

  it('changes with a failing check name or its failure signature', () => {
    expect(progressFingerprint(pr({ failingChecks: [{ name: 'lint', signature: 'FAILURE' }] }), issue())).not.toBe(base)
    expect(progressFingerprint(pr({ failingChecks: [{ name: 'build', signature: 'TIMED_OUT' }] }), issue())).not.toBe(base)
  })

  it('changes when the checks finish with no failing check names', () => {
    expect(progressFingerprint(pr({ checks: 'pending', failingChecks: [] }), issue())).not.toBe(progressFingerprint(pr({ checks: 'success', failingChecks: [] }), issue()))
  })

  it('changes with the story marker state', () => {
    expect(progressFingerprint(pr(), issue({ marker: { status: 'blocked', rawStatus: 'blocked', reason: 'waits', until: null, confirmedAt: null } }))).not.toBe(base)
  })

  it('changes with the last human comment and ignores a bot comment', () => {
    const human = { login: 'example-owner', createdAt: '2026-10-28T10:00:00Z', isBot: false }
    const bot = { login: 'docketship[bot]', createdAt: '2026-10-28T11:00:00Z', isBot: true }
    const withHuman = progressFingerprint(pr(), issue({ recentComments: [human] }))
    expect(withHuman).not.toBe(base)
    expect(progressFingerprint(pr(), issue({ recentComments: [human, bot] }))).toBe(withHuman)
    expect(progressFingerprint(pr(), issue({ recentComments: [human, { ...human, createdAt: '2026-10-28T12:00:00Z' }] }))).not.toBe(withHuman)
  })

  it('ignores mergeability, which is not progress by itself', () => {
    expect(progressFingerprint(pr({ mergeable: 'CONFLICTING' }), issue())).toBe(base)
  })
})

describe('nextActor', () => {
  const none: Facts = { kind: 'checking' }
  it('is the agent for a red, conflicting or changes-requested PR', () => {
    expect(nextActor(pr(), issue(), none)).toBe('agent')
    expect(nextActor(pr({ checks: 'pending', mergeable: 'CONFLICTING' }), issue(), none)).toBe('agent')
    expect(nextActor(pr({ checks: 'success', reviewDecision: 'CHANGES_REQUESTED' }), issue(), none)).toBe('agent')
  })
  it('is nobody for a story marked done or dropped', () => {
    const marker = (status: 'done' | 'dropped') => ({ status, rawStatus: status, reason: null, until: null, confirmedAt: null })
    expect(nextActor(pr(), issue({ marker: marker('done') }), none)).toBe('nobody')
    expect(nextActor(pr(), issue({ marker: marker('dropped') }), none)).toBe('nobody')
  })
  it('is a person for a held PR and for a story that waits on a decision', () => {
    expect(nextActor(pr({ checks: 'success', failingChecks: [] }), issue(), { kind: 'needs-review', holds: ['risk some'] })).toBe('person')
    expect(nextActor(pr(), issue({ labels: ['needs-decision'] }), none)).toBe('person')
    expect(nextActor(pr(), issue({ marker: { status: 'needs-input', rawStatus: 'needs-input', reason: 'q', until: null, confirmedAt: null } }), none)).toBe('person')
  })
})

describe('pickWakeRepeats', () => {
  const wake = (value: string, at: string, over: Partial<AutomationRecord> = {}): AutomationRecord => ({ threadId: 't1', rule: 'wake', key: 'pr:o/r#12', value, at, ...over })
  const input = (automation: AutomationRecord[]) => ({ automation, prs: [pr()], issues: [issue()] })
  const fp = progressFingerprint(pr(), issue())
  const v = `failure|MERGEABLE|${fp}`

  it('parks the story as needs-decision after three identical fingerprints in a row', () => {
    const records = [wake(v, '2026-10-29T01:00:00Z'), wake(v, '2026-10-29T02:00:00Z'), wake(v, '2026-10-29T03:00:00Z')]
    expect(pickWakeRepeats(input(records))).toEqual([{ story: 'story:o/r#1', threadId: 't1', fingerprint: fp }])
  })

  it('does not park on two, on a changed fingerprint between them, or once parked', () => {
    expect(pickWakeRepeats(input([wake(v, '2026-10-29T01:00:00Z'), wake(v, '2026-10-29T02:00:00Z')]))).toEqual([])
    const other = `failure|MERGEABLE|${progressFingerprint(pr({ headSha: 'sha-2' }), issue())}`
    expect(pickWakeRepeats(input([wake(v, '2026-10-29T01:00:00Z'), wake(other, '2026-10-29T02:00:00Z'), wake(v, '2026-10-29T03:00:00Z')]))).toEqual([])
    const three = [wake(v, '2026-10-29T01:00:00Z'), wake(v, '2026-10-29T02:00:00Z'), wake(v, '2026-10-29T03:00:00Z')]
    expect(pickWakeRepeats(input([...three, { threadId: 't1', rule: 'wake-parked', key: fp, value: null, at: '2026-10-29T04:00:00Z' }]))).toEqual([])
  })

  it('ignores a wake record with no fingerprint segment', () => {
    const old = 'failure|MERGEABLE'
    expect(pickWakeRepeats(input([wake(old, '2026-10-29T01:00:00Z'), wake(old, '2026-10-29T02:00:00Z'), wake(old, '2026-10-29T03:00:00Z')]))).toEqual([])
  })
})

describe('nudgeFingerprintOfValue (#4486)', () => {
  it('reads a bare fingerprint whole, a wake-shaped value by its third segment, and null for no fingerprint', () => {
    expect(nudgeFingerprintOfValue('3f836b814f7d')).toBe('3f836b814f7d')
    expect(nudgeFingerprintOfValue('success|MERGEABLE|3f836b814f7d')).toBe('3f836b814f7d')
    expect(nudgeFingerprintOfValue('success|MERGEABLE')).toBeNull()
    expect(nudgeFingerprintOfValue('')).toBeNull()
    expect(nudgeFingerprintOfValue(null)).toBeNull()
  })
})
