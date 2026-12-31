// #1415: one pure function decides what a click on a row action does; CellAction, MenuAction and SideAction render its tag.
import { describe, expect, it } from 'vitest'
import type { Action, ActionOp } from '../../src/core/model.js'
import { actionOutcome, INPUT_OPS, linkFor, type ActionContext } from '../../src/page/action-outcome.js'
import { makeRow } from '../helpers/page-row.js'

const row = makeRow()
const ctx = (over: Partial<ActionContext> = {}): ActionContext => ({ row, inFlight: false, confirming: false, ...over })
const act = (op: ActionOp, extra: Pick<Action, 'confirm' | 'disabled'> = {}): Action => ({ op, ...extra })

describe('actionOutcome', () => {
  it('disabled: carries the reason, and wins over every other state', () => {
    const action = act('merge', { disabled: 'checks are red', confirm: 'Merge this PR?' })
    expect(actionOutcome(action, ctx())).toEqual({ kind: 'disabled', reason: 'checks are red' })
    expect(actionOutcome(action, ctx({ inFlight: true, confirming: true }))).toEqual({ kind: 'disabled', reason: 'checks are red' })
  })

  it('busy: a request is open for the row, even for a link op or a confirming op', () => {
    expect(actionOutcome(act('start'), ctx({ inFlight: true }))).toEqual({ kind: 'busy' })
    expect(actionOutcome(act('close', { confirm: 'Close this issue?' }), ctx({ inFlight: true, confirming: true }))).toEqual({ kind: 'busy' })
    const withEpic = makeRow({ over: { epic: { key: 'epic:o/r#9', title: 'E', url: 'https://github.com/o/r/issues/9' } } })
    expect(actionOutcome(act('open-epic'), ctx({ row: withEpic, inFlight: true }))).toEqual({ kind: 'busy' })
  })

  it('link: an op that opens a page returns its href', () => {
    const withEpic = makeRow({ over: { epic: { key: 'epic:o/r#9', title: 'E', url: 'https://github.com/o/r/issues/9' } } })
    expect(actionOutcome(act('open-epic'), ctx({ row: withEpic }))).toEqual({ kind: 'link', href: 'https://github.com/o/r/issues/9' })
  })

  it('link: an op with no page to open (no parent epic) posts instead', () => {
    expect(linkFor(row, 'open-epic')).toBeNull()
    expect(actionOutcome(act('open-epic'), ctx())).toEqual({ kind: 'post' })
  })

  // docketship#425: a branch row's Open branch opens the branch's page on GitHub.
  it('link: open-branch returns the branch page the row carries, and posts when the row has none', () => {
    const branchRow = makeRow({ over: { kind: 'branch', url: 'https://github.com/o/r/tree/study/six-folders' } })
    expect(actionOutcome(act('open-branch'), ctx({ row: branchRow }))).toEqual({ kind: 'link', href: 'https://github.com/o/r/tree/study/six-folders' })
    expect(linkFor(makeRow({ over: { kind: 'branch', url: '' } }), 'open-branch')).toBeNull()
  })

  it('confirm: an action already asking carries its prompt; Yes posts it', () => {
    expect(actionOutcome(act('close', { confirm: 'Close this issue?' }), ctx({ confirming: true }))).toEqual({ kind: 'confirm', prompt: 'Close this issue?' })
    expect(actionOutcome(act('stop'), ctx({ confirming: true }))).toEqual({ kind: 'confirm', prompt: undefined })
  })

  it('input: each typed-input op opens the expand panel, with or without a confirm', () => {
    for (const op of INPUT_OPS) expect(actionOutcome(act(op), ctx())).toEqual({ kind: 'input' })
    expect(actionOutcome(act('reply', { confirm: 'Send?' }), ctx())).toEqual({ kind: 'input' })
  })

  it('snooze: the op opens the snooze popover', () => {
    expect(actionOutcome(act('snooze'), ctx())).toEqual({ kind: 'snooze' })
  })

  it('ask: an action with a confirm asks first', () => {
    expect(actionOutcome(act('close', { confirm: 'Close this issue?' }), ctx())).toEqual({ kind: 'ask', prompt: 'Close this issue?' })
  })

  it('post: any other action posts its op', () => {
    expect(actionOutcome(act('start'), ctx())).toEqual({ kind: 'post' })
  })
})
