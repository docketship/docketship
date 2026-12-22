// docketship#5155: a Stalled button presses only what the PR row it names offers. A row that lists no `rerun-checks`, or lists it disabled, draws a grey button with the reason instead of a press that the hub refuses.
import { describe, expect, it } from 'vitest'
import type { WhyLine } from '../../../src/core/why-live.js'
import { pressFailure, stalledView } from '../../../src/page/v2/model.js'

const line = (cause: 'ci-red' | 'conflict' | 'review', pr: string): WhyLine => ({
  epic: { ref: 'acme/app#1', name: 'Epic one' }, ref: 'acme/app#7', title: 't', pr: 'PR #91', chain: null, sentence: cause === 'conflict' ? 'Conflicts with develop.' : cause === 'review' ? 'moscow-review red.' : 'test-app red.',
  targets: [`pr:${pr}`, 'story:acme/app#7'], button: null, tone: 'stuck', track: [], cause,
})

type PressRows = Parameters<typeof stalledView>[3]
const press = (line: WhyLine, rows: PressRows): ReturnType<typeof stalledView>['rows'][number] => {
  const row = stalledView([line], [], {}, rows).rows[0]
  if (row === undefined) throw new Error('no epic row')
  return row
}

describe('Stalled button availability', () => {
  it('Retry CI presses rerun-checks when the PR row lists it', () => {
    expect(press(line('ci-red', 'acme/app#91'), [{ key: 'pr:acme/app#91', actions: [{ op: 'fix' }, { op: 'rerun-checks' }] }]).press).toEqual({ kind: 'row', key: 'pr:acme/app#91', op: 'rerun-checks' })
  })

  it('a PR row without rerun-checks presses the next step it does offer', () => {
    const row = press(line('ci-red', 'acme/app#91'), [{ key: 'pr:acme/app#91', actions: [{ op: 'fix' }, { op: 'open-pr' }] }])
    expect(row.button).toBe('Fix CI')
    expect(row.press).toEqual({ kind: 'row', key: 'pr:acme/app#91', op: 'fix' })
  })

  it('a PR row that offers no step names the reason', () => {
    const row = press(line('ci-red', 'acme/app#91'), [{ key: 'pr:acme/app#91', actions: [{ op: 'open-pr' }] }])
    expect(row.button).toBe('Retry CI')
    expect(row.press).toEqual({ kind: 'unavailable', reason: 'PR acme/app#91 offers no action that restarts it right now.' })
  })

  it('a disabled rerun-checks carries its own tooltip as the reason', () => {
    const row = press(line('ci-red', 'acme/app#91'), [{ key: 'pr:acme/app#91', actions: [{ op: 'rerun-checks', disabled: 'Checks are already running.' }] }])
    expect(row.press).toEqual({ kind: 'unavailable', reason: 'Checks are already running.' })
  })

  it('a PR row the page did not read names the ref', () => {
    expect(press(line('ci-red', 'acme/app#91'), [{ key: 'pr:acme/app#92', actions: [{ op: 'rerun-checks' }] }]).press).toEqual({ kind: 'unavailable', reason: 'The hub has no row for PR acme/app#91 or story acme/app#7.' })
  })

  it('matches the row key whatever its case', () => {
    expect(press(line('ci-red', 'Acme/App#91'), [{ key: 'pr:acme/app#91', actions: [{ op: 'rerun-checks' }] }]).press).toMatchObject({ kind: 'row', op: 'rerun-checks' })
  })

  it('Fix conflict greys when the PR row does not offer fix', () => {
    expect(press(line('conflict', 'acme/app#92'), [{ key: 'pr:acme/app#92', actions: [{ op: 'rerun-checks' }] }]).press).toEqual({ kind: 'unavailable', reason: 'PR acme/app#92 offers no action that restarts it right now.' })
  })

  // Live, 2026-12-22: a red `moscow-review` is cleared by a review of the head, not by Retry CI.
  it('a moscow-review red presses Start review, never Retry CI', () => {
    const row = press(line('review', 'acme/app#91'), [{ key: 'pr:acme/app#91', actions: [{ op: 'fix' }, { op: 'rerun-checks' }, { op: 'review' }] }])
    expect(row.button).toBe('Start review')
    expect(row.tag).toBe('REVIEW')
    expect(row.detail).toBe('PR #91 · moscow-review failing')
    expect(row.press).toEqual({ kind: 'row', key: 'pr:acme/app#91', op: 'review' })
  })

  it('Start review greys when the PR row does not offer review', () => {
    expect(press(line('review', 'acme/app#91'), [{ key: 'pr:acme/app#91', actions: [{ op: 'rerun-checks' }] }]).press).toEqual({ kind: 'unavailable', reason: 'PR acme/app#91 offers no action that restarts it right now.' })
  })

  it('leaves the press alone while no rows are read', () => {
    expect(press(line('ci-red', 'acme/app#91'), undefined).press).toEqual({ kind: 'row', key: 'pr:acme/app#91', op: 'rerun-checks' })
  })
})

// docketship#5155: the row's refusal talks to the owner, never in op names.
describe('Stalled press refusal copy', () => {
  it('turns the hub\'s missing-op conflict into one plain sentence', () => {
    expect(pressFailure('rerun-checks is not available on this row')).toEqual({ message: 'Checks are already running, or this PR changed.', retryable: false, stale: true })
  })

  it('keeps a role refusal and a missing head sha as they are, with no Retry', () => {
    expect(pressFailure('Re-run checks needs the maintainer role; dana-dev is a guest.')).toEqual({ message: 'Re-run checks needs the maintainer role; dana-dev is a guest.', retryable: false, stale: false })
    expect(pressFailure('This PR has no head sha to re-run checks at')).toEqual({ message: 'This PR has no head sha to re-run checks at', retryable: false, stale: false })
  })

  it('offers Retry for a transport failure', () => {
    expect(pressFailure('the hub is down')).toEqual({ message: 'the hub is down', retryable: true, stale: false })
  })
})
