// docketship#3257: the thread contract carries the Run step contract and the read-only rule.
// docketship#4271: both moved to rules/parking-brief.md, which the contract and the Start brief point to.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setOwner, type Owner } from '../../src/core/owner.js'
import { renderRule } from '../../src/templates/templates.js'

let previousOwner: Owner
beforeAll(() => {
  previousOwner = setOwner({ login: 'ada', name: 'Ada' })
})
afterAll(() => {
  setOwner(previousOwner)
})

describe.each(['parking-brief'])('the %s rule', (name) => {
  let text = ''
  beforeAll(() => {
    text = renderRule(name)
  })

  it('names the four parts of a Run step and the command that posts it', () => {
    for (const part of ['`when`', '`where`', '`command`', '`changes`']) expect(text).toContain(part)
    expect(text).toMatch(/--file <json>/)
    expect(text).toContain('docketship run post')
    expect(text).toContain('"kind":"after-merge"')
  })

  it('tells the thread to run read-only steps itself and keep them off the owner\'s card', () => {
    expect(text).toContain('Read-only steps run in this thread')
    expect(text).toContain('A read-only step never reaches Ada\'s card')
    expect(text).toContain('this thread never runs it')
  })
})
