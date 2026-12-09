// docketship#2953: the packaged epic body tells the epic thread to set the phase label on each phase change.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('src/templates/body-epic.md', () => {
  const body = readFileSync(new URL('../../src/templates/body-epic.md', import.meta.url), 'utf8')
  it('names the three phase labels and says to set one on each phase change', () => {
    expect(body).toMatch(/## Phase/)
    for (const label of ['phase:explore', 'phase:build', 'phase:tail']) expect(body).toContain(`\`${label}\``)
    expect(body).toMatch(/each phase change/)
  })
})
