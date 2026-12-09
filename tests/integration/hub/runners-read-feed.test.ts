// docketship#2648 (reqts/hub-event-derive.md, rule 5): a runner converted to the row feed never derives a row and never lists every row. The feed's interface has no all-rows call, so a runner can reach a row only by key.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const HUB = new URL('../../../packages/hub/src/', import.meta.url)
const CONVERTED = ['automation-settle.ts', 'automation-message.ts', 'automation-budget.ts']

describe('the runners converted to the row feed (docketship#2648)', () => {
  for (const file of CONVERTED) {
    const source = readFileSync(new URL(file, HUB), 'utf8')
    it(`${file} imports no row derive, calls no hubInputs, and holds no whole-world row list`, () => {
      expect(source).not.toMatch(/\bderiveRows\b|\bcreateRowCache\b|\bhubInputs\b|\bincrementalRows\b|\bdueInputOf\b/)
      expect(source).not.toMatch(/\.rows\(\)/)
      expect(source).toMatch(/rowFeed/)
    })
  }

  it('the feed interface offers a take of changed subjects, a settle and a lookup by key, and no listing of every row', () => {
    const source = readFileSync(new URL('row-feed.ts', HUB), 'utf8')
    const iface = source.slice(source.indexOf('export interface RowFeed'), source.indexOf('/** The feed over'))
    expect(iface).toMatch(/take\(consumer: string\)/)
    expect(iface).toMatch(/rowOf\(key: SubjectKey\)/)
    expect(iface).not.toMatch(/rows\(\)/)
  })
})
