// docketship#2700 (reqts/answer-pass.md, "Briefs"): a thread asks James only for a class on the owner-only list, names the class on the first line, and decides everything else itself.
import { describe, expect, it } from 'vitest'
import { OWNER_ONLY_DEFAULT } from '../../src/core/answer-pass.ts'
import { renderRule, renderTemplate } from '../../src/templates/templates.ts'

// docketship#4271: the owner-only gate, the class list and the Never-ask list moved to rules/owner-only.md.
const surfaces: Array<[string, () => string]> = [
  ['owner-only rule, asking thread', () => renderRule('owner-only')],
  ['owner-only rule, parking thread', () => renderRule('owner-only', true)],
]

describe('the owner-only rule in the briefs', () => {
  it.each(surfaces)('%s names the first-line tag and each default class', (_name, render) => {
    const text = render()
    expect(text).toContain('Owner-only: <class>')
    for (const kind of OWNER_ONLY_DEFAULT) expect(text).toContain(`\`${kind}\``)
  })

  it.each(surfaces)('%s limits questions to the owner\'s five kinds and asks for a plain recommendation', (_name, render) => {
    const text = render()
    expect(text).toContain('an executive or product decision')
    expect(text).toContain('a major architecture change')
    expect(text).toContain('a major mechanical-engineering-impacting change')
    expect(text).toMatch(/an action only \S+ can take/)
    expect(text).toMatch(/Claude's recommendation and a one-line reason/)
    expect(text).toMatch(/no file path/)
  })

  it.each(surfaces)('%s sends every other decision to ## Guesses with the rejected alternative', (_name, render) => {
    const text = render()
    expect(text).toContain('## Guesses')
    expect(text).toMatch(/alternative/)
  })
})

describe('the owner-only tag in the other briefs', () => {
  const vars = { repo: 'o/r', number: '1', url: 'u', bodyEdit: 'docketship body-edit' }
  it.each(['_no-ask', '_unwatched', '_unwatched-pr'])('%s asks for the tag and the ## Guesses fallback', (name) => {
    const text = renderTemplate(name, vars)
    expect(text).toContain('Owner-only: <class>')
    expect(text).toContain('## Guesses')
  })
  it('the owner-only and Done-when rules point to the gate and restrict James: Done-when items', () => {
    const text = `${renderRule('owner-only')}\n${renderRule('done-when-drafting')}`
    expect(text).toContain('Owner-only: <class>')
    expect(text).toContain('## Guesses')
    expect(text).toContain('`owner-done-when` class')
  })
})
