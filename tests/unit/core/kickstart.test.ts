// The Stalled panel's main button is the first step of its cause that the hub's row offers. Live, 2026-12-22: the panel drew one fixed button per cause, so most buttons were refused by the row they named.
import { describe, expect, it } from 'vitest'
import { kickstartOf } from '../../../src/core/kickstart.js'
import type { StalledCause, WhyLine } from '../../../src/core/why-live.js'

const line = (cause: StalledCause): WhyLine => ({
  epic: { ref: 'acme/app#1', name: 'Epic one' }, ref: 'acme/app#7', title: 't', pr: 'PR #91', chain: null, sentence: 'test-app red.',
  targets: ['pr:acme/app#91', 'story:acme/app#7'], button: null, tone: 'stuck', track: [], cause,
})
const row = (...ops: Array<string | { op: string; disabled?: string; confirm?: string }>) => [{ key: 'pr:acme/app#91', headSha: 'abc1234', actions: ops.map((o) => (typeof o === 'string' ? { op: o } : o)) }]

describe('kickstartOf', () => {
  it.each<[StalledCause, string[], string, string]>([
    ['ci-red', ['fix', 'rerun-checks', 'discuss'], 'rerun-checks', 'Retry CI'],
    ['ci-red', ['fix', 'discuss'], 'fix', 'Fix CI'],
    ['ci-red', ['start-new', 'open', 'reply', 'discuss'], 'start-new', 'Start new fix'],
    ['ci-red', ['open', 'reply'], 'reply', 'Nudge thread'],
    ['ci-red', ['retry', 'discuss'], 'retry', 'Retry thread'],
    ['review', ['fix', 'rerun-checks', 'review'], 'review', 'Start review'],
    ['review', ['open', 'reply'], 'reply', 'Nudge thread'],
    ['review', ['retry', 'discuss'], 'retry', 'Retry thread'],
    ['conflict', ['fix', 'rerun-checks'], 'fix', 'Fix conflict'],
    ['conflict', ['open', 'reply'], 'reply', 'Nudge thread'],
    ['held', ['merge', 'review', 'reply'], 'reply', 'Second look'],
    ['held', ['merge', 'review', 'mark-reviewed', 'close-pr', 'thread-on-this', 'discuss'], 'merge', 'Merge'],
    ['held', ['merge-now', 'thread-on-this'], 'merge-now', 'Merge now'],
    ['waiting', ['open', 'reply'], 'reply', 'Second look'],
    ['waiting', ['fix', 'rerun-checks', 'thread-on-this'], 'thread-on-this', 'Start a thread'],
  ])('%s on a row that offers %j presses %s', (cause, ops, op, label) => {
    expect(kickstartOf(line(cause), row(...ops))).toMatchObject({ kind: 'press', key: 'pr:acme/app#91', op, label })
  })

  it('never offers Retry CI for a review, which a new head would make stale', () => {
    expect(kickstartOf(line('review'), row('fix', 'rerun-checks'))).toMatchObject({ kind: 'none' })
  })

  it('sends text with a reply and a new thread, and none with a verb that takes none', () => {
    expect(kickstartOf(line('ci-red'), row('reply'))).toMatchObject({ text: expect.stringContaining('test-app red.') })
    expect(kickstartOf(line('held'), row('reply'))).toMatchObject({ text: expect.stringMatching(/^Second look\./) })
    expect(kickstartOf(line('ci-red'), row('rerun-checks'))).not.toHaveProperty('text')
  })

  it('a merge always asks first and names the head the page showed', () => {
    expect(kickstartOf(line('held'), row({ op: 'merge', confirm: 'Merge this PR? It is held: x' }))).toMatchObject({ op: 'merge', confirm: 'Merge this PR? It is held: x', headSha: 'abc1234' })
    expect(kickstartOf(line('held'), row('merge-now'))).toMatchObject({ op: 'merge-now', confirm: 'Merge this PR?' })
  })

  it('skips a disabled merge, but a disabled Retry CI stops with its reason, since the checks may be running', () => {
    expect(kickstartOf(line('held'), row({ op: 'merge', disabled: 'no checks' }, 'thread-on-this'))).toMatchObject({ op: 'thread-on-this' })
    expect(kickstartOf(line('ci-red'), row({ op: 'rerun-checks', disabled: 'Checks are already running.' }, 'fix'))).toEqual({ kind: 'none', label: 'Retry CI', reason: 'Checks are already running.' })
  })

  it('presses the story row when the PR row offers no step, with the key in the row\'s own case', () => {
    expect(kickstartOf(line('ci-red'), [...row('open-pr'), { key: 'story:Acme/App#7', actions: [{ op: 'reply' }] }])).toMatchObject({ key: 'story:Acme/App#7', op: 'reply' })
  })

  it('names what is missing when no row is read or none offers a step', () => {
    expect(kickstartOf(line('ci-red'), [])).toEqual({ kind: 'none', label: 'Retry CI', reason: 'The hub has no row for PR acme/app#91 or story acme/app#7.' })
    expect(kickstartOf(line('ci-red'), row('open-pr'))).toEqual({ kind: 'none', label: 'Retry CI', reason: 'PR acme/app#91 offers no action that restarts it right now.' })
  })
})
