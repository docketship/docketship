// docketship#1405: one `ACTION_SPEC` record (core: group, effect, pending, launch, role) and one `ACTION_UI` record (page: words,
// tip, icon, class) replace the op-keyed tables. `tests/fixtures/action-spec-develop.json` holds every value as `origin/develop`
// at 3a01fd91 had it, so a move that changes one label, tip or group fails here.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ACTION_SPEC, actionSpec, isLaunchOp, LAUNCH_OPS } from '../../../src/core/action-spec.js'
import { ACTION_OPS, type ActionOp } from '../../../src/core/model.js'
import { ACTION_UI } from '../../../src/page/action-ui.js'

interface DevelopOp {
  group: string
  effect: string
  pending: string
  wait: string
  label: string
  tip: string
  cellClass: string | null
  buttonWord: string | null
  textOpenWord: string | null
  threadNoun: [string, string] | null
  role: string | null
  gatedLabel: string | null
}

const develop = JSON.parse(readFileSync(new URL('../../fixtures/action-spec-develop.json', import.meta.url), 'utf8')) as Record<ActionOp, DevelopOp>
const DEVELOP_LAUNCH_OPS = ['start', 'start-new', 'retry', 'answer', 'answer-with-text', 'review', 'define', 'repro', 'approve', 'verify', 'unblock', 'fix', 'thread-on-this', 'discuss', 'start-now']

describe('ACTION_SPEC and ACTION_UI', () => {
  it('hold exactly the ops of ACTION_OPS', () => {
    expect(Object.keys(ACTION_SPEC).sort()).toEqual([...ACTION_OPS].sort())
    expect(Object.keys(ACTION_UI).sort()).toEqual([...ACTION_OPS].sort())
    expect(Object.keys(develop).sort()).toEqual([...ACTION_OPS].sort())
  })

  it.each([...ACTION_OPS])('%s keeps the group, effect, pending pattern, label, tip and wait text it had on develop', (op) => {
    const was = develop[op]
    expect(ACTION_SPEC[op].group).toBe(was.group)
    expect(ACTION_SPEC[op].effect).toBe(was.effect)
    expect(ACTION_SPEC[op].pending).toBe(was.pending)
    expect(ACTION_UI[op].label).toBe(was.label)
    expect(ACTION_UI[op].tip).toBe(was.tip)
    expect(ACTION_UI[op].wait).toBe(was.wait)
  })

  it.each([...ACTION_OPS])('%s keeps the class, suggestion words, thread noun and role gate it had on develop', (op) => {
    const was = develop[op]
    expect(ACTION_UI[op].cellClass ?? null).toBe(was.cellClass)
    expect(ACTION_UI[op].buttonWord ?? null).toBe(was.buttonWord)
    expect(ACTION_UI[op].textOpenWord ?? null).toBe(was.textOpenWord)
    expect(ACTION_UI[op].threadNoun ?? null).toEqual(was.threadNoun)
    expect(actionSpec(op).role?.min ?? null).toBe(was.role)
    expect(actionSpec(op).role?.label ?? null).toBe(was.gatedLabel)
  })

  it('derive the launch ops, which are the 14 ops develop listed three times', () => {
    expect([...LAUNCH_OPS].sort()).toEqual([...DEVELOP_LAUNCH_OPS].sort())
    for (const op of ACTION_OPS) expect(isLaunchOp(op), op).toBe(DEVELOP_LAUNCH_OPS.includes(op))
  })
})
