// docketship#186: a card that asks the owner for a step outside docketship offers "Done, continue the thread" before "Settle thread".
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import type { Presentation, RowState } from '../../../src/core/model.js'

function decide(detail: string, ops: string[] = ['reply', 'settle']) {
  const p = { section: 'needs-you', need: 'answer', label: detail, primary: 'settle', actions: ops.map((op) => ({ op })) } as unknown as Presentation
  const state = { kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail } } as unknown as RowState
  return decisionFor(state, p, { title: 'A story' })
}

const expectDoneBeforeSettle = (d: ReturnType<typeof decide>): void => {
  const at = labels(d)
  expect(at[0]).toBe('Done, continue the thread')
  expect(at.indexOf('Settle thread')).toBeGreaterThan(0)
}
const labels = (d: ReturnType<typeof decide>): string[] => d.options.map((o) => o.label)

describe('an owner-step card offers Done before Settle (docketship#186)', () => {
  it('a task card lists "Done, continue the thread" first and "Settle thread" after it', () => {
    const d = decide('run `blacksmith auth login` on this Mac and finish the browser OAuth')
    expect(d.task).toBeDefined()
    expectDoneBeforeSettle(d)
    expect(d.options[0]).toMatchObject({ op: 'reply', text: `Done: ${d.task!.step}` })
  })

  it('a task card with no secret in its step offers no Send option', () => {
    expect(labels(decide('run `blacksmith auth login` on this Mac and finish the browser OAuth'))).not.toContain('Send it through T3')
  })

  it('a card whose step names a secret lists "Send it through T3" first, then Done, with Settle last', () => {
    const d = decide('Issue the dev probe invite and send its token')
    expect(d.task).toBeUndefined()
    expect(labels(d)).toEqual(['Send it through T3', 'Done, continue the thread', 'Reply', 'Settle thread'])
    expect(d.options[1]!.text).toContain('Issue the dev probe invite and send its token')
  })

  it('the Send option replies with the value name and a request_secret instruction, and holds no value', () => {
    const d = decide('Issue the dev probe invite and send its token')
    const send = d.options[0]!
    expect(send.op).toBe('reply')
    expect(send.text).toContain('Issue the dev probe invite and send its token')
    expect(send.text).toContain('request_secret')
    expect(send.text).not.toMatch(/[A-Za-z0-9_-]{32,}/)
  })

  it('a design question that mentions a key keeps its options', () => {
    expect(labels(decide('Which key replaces the denylist line in the allow file?'))).toEqual(['Reply', 'Settle thread'])
  })

  it('a row that takes no reply text gets no Done option', () => {
    expect(labels(decide('run `x` on this Mac', ['settle']))).toEqual(['Settle thread'])
  })
})
