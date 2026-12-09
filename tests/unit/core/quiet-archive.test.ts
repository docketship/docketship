// docketship#2148: the one predicate every archive path calls.
import { describe, expect, it } from 'vitest'
import { ARCHIVE_SETTLE_RULES, quietEnoughToArchive } from '../../../src/core/quiet-archive.js'
import { MIN, iso, message, run, thread } from '../../helpers/runtime-fixtures.js'

const done = thread({ runs: [run('completed')], messages: [message('m1', 'Merged.\nYOU CAN SETTLE THIS ISSUE NOW.')] })

describe('quietEnoughToArchive', () => {
  it('lists the settle rules whose work is finished', () => {
    expect([...ARCHIVE_SETTLE_RULES].sort()).toEqual(['settle-closed', 'settle-on-done', 'settle-row', 'settle-superseded'])
  })

  it('accepts settle-closed for a docketship-launched thread even when its old ending asked or errored, and refuses open input or non-docketship threads', () => {
    const waiting = thread({ runs: [run('completed')], messages: [message('m1', 'WAITING ON OWNER: review the PR')] })
    const errored = thread({ runs: [{ ...run('failed'), error: 'API outage' }], messages: [] })
    expect(quietEnoughToArchive({ rule: 'settle-closed', thread: waiting, parked: null, launchedByDocketship: true })).toBe(true)
    expect(quietEnoughToArchive({ rule: 'settle-closed', thread: errored, parked: null, launchedByDocketship: true })).toBe(true)
    expect(quietEnoughToArchive({ rule: 'settle-closed', thread: { ...waiting, openUserInput: 'Which?' }, parked: null, launchedByDocketship: true })).toBe(false)
    expect(quietEnoughToArchive({ rule: 'settle-closed', thread: waiting, parked: false, launchedByDocketship: false })).toBe(false)
  })

  it('accepts a finished thread with no question and a story that is not parked', () => {
    expect(quietEnoughToArchive({ rule: 'settle-on-done', thread: done, parked: false, launchedByDocketship: true })).toBe(true)
  })

  it.each(['settle-blocked', 'settle-untyped', 'settle-stalled', 'settle-guard', 'settle-undelivered', 'settle-cancelled'])('refuses %s, where the work is not finished', (rule) => {
    expect(quietEnoughToArchive({ rule, thread: done, parked: false, launchedByDocketship: true })).toBe(false)
  })

  it('refuses an open user-input request', () => {
    expect(quietEnoughToArchive({ rule: 'settle-on-done', thread: { ...done, openUserInput: 'Which branch?' }, parked: false, launchedByDocketship: true })).toBe(false)
  })

  it('refuses a parked story, and a story whose parked state is unknown', () => {
    expect(quietEnoughToArchive({ rule: 'settle-on-done', thread: done, parked: true, launchedByDocketship: true })).toBe(false)
    expect(quietEnoughToArchive({ rule: 'settle-on-done', thread: done, parked: null, launchedByDocketship: true })).toBe(false)
  })

  it('refuses a thread docketship did not launch, and one whose launch is unknown', () => {
    expect(quietEnoughToArchive({ rule: 'settle-on-done', thread: done, parked: false, launchedByDocketship: false })).toBe(false)
    expect(quietEnoughToArchive({ rule: 'settle-on-done', thread: done, parked: false, launchedByDocketship: null })).toBe(false)
  })

  it('no longer archives under settle-hand, even for a launched thread', () => {
    expect(quietEnoughToArchive({ rule: 'settle-hand', thread: done, parked: false, launchedByDocketship: true })).toBe(false)
  })

  it('refuses a prose question ending', () => {
    const asking = thread({ runs: [run('completed')], messages: [message('m1', 'Which branch should I use?')] })
    expect(quietEnoughToArchive({ rule: 'settle-hand', thread: asking, parked: false, launchedByDocketship: true })).toBe(false)
  })

  it('refuses a waiting-on ending', () => {
    const waiting = thread({ runs: [run('completed')], messages: [message('m1', 'Waiting on James to review the PR.\nWAITING ON JAMES: review the PR')] })
    expect(quietEnoughToArchive({ rule: 'settle-hand', thread: waiting, parked: false, launchedByDocketship: true })).toBe(false)
  })

  it('refuses a thread it cannot read', () => {
    expect(quietEnoughToArchive({ rule: 'settle-on-done', thread: undefined, parked: false, launchedByDocketship: true })).toBe(false)
  })

  // Messages read newest first.

  it('refuses a thread whose earlier assistant message asked a question and whose final message is neutral', () => {
    const t = thread({ runs: [run('completed')], messages: [message('m2', 'Done. Merged.\nYOU CAN SETTLE THIS ISSUE NOW.', { createdAt: iso(-20*MIN) }), message('m1', 'Should I target develop or main?', { createdAt: iso(-30*MIN) })] })
    expect(quietEnoughToArchive({ rule: 'settle-on-done', thread: t, parked: false, launchedByDocketship: true })).toBe(false)
  })

  it('refuses an earlier WAITING ON line followed by a neutral final message', () => {
    const t = thread({ runs: [run('completed')], messages: [message('m2', 'Finished.', { createdAt: iso(-20*MIN) }), message('m1', 'Pausing.\nWAITING ON JAMES: pick a branch', { createdAt: iso(-30*MIN) })] })
    expect(quietEnoughToArchive({ rule: 'settle-hand', thread: t, parked: false, launchedByDocketship: true })).toBe(false)
  })

  it('refuses a question mid-message, on a line of its own', () => {
    const t = thread({ runs: [run('completed')], messages: [message('m2', 'Finished.', { createdAt: iso(-20*MIN) }), message('m1', 'Which branch do you want?\nI will start on develop meanwhile.', { createdAt: iso(-30*MIN) })] })
    expect(quietEnoughToArchive({ rule: 'settle-hand', thread: t, parked: false, launchedByDocketship: true })).toBe(false)
  })

  it('ignores a question James already answered with a later message', () => {
    const t = thread({ runs: [run('completed')], messages: [message('m3', 'Merged.\nYOU CAN SETTLE THIS ISSUE NOW.', { createdAt: iso(-10*MIN) }), message('m2', 'develop, please', { createdAt: iso(-20*MIN),  role: 'user'  }), message('m1', 'Should I target develop or main?', { createdAt: iso(-30*MIN) })] })
    expect(quietEnoughToArchive({ rule: 'settle-on-done', thread: t, parked: false, launchedByDocketship: true })).toBe(true)
  })

  it('does not count a docketship nudge as James answering', () => {
    const t = thread({ runs: [run('completed')], messages: [message('m3', 'Finished.', { createdAt: iso(-10*MIN) }), message('m2', 'Please end your turn properly.', { createdAt: iso(-20*MIN),  role: 'user', createdBy: 'docketship'  }), message('m1', 'Should I target develop or main?', { createdAt: iso(-30*MIN) })] })
    expect(quietEnoughToArchive({ rule: 'settle-hand', thread: t, parked: false, launchedByDocketship: true })).toBe(false)
  })

  it('ignores a question mark inside a code fence', () => {
    const t = thread({ runs: [run('completed')], messages: [message('m1', 'Merged.\n```\nx ? y : z\nwhat?\n```\nYOU CAN SETTLE THIS ISSUE NOW.', { createdAt: iso(-30*MIN) })] })
    expect(quietEnoughToArchive({ rule: 'settle-on-done', thread: t, parked: false, launchedByDocketship: true })).toBe(true)
  })
})
