// docketship#2935: a parse that changed nothing is the record itself; a parse that changed something (a default added, an unknown key dropped) is the parse.
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { reuseIfUnchanged } from '../../../src/core/reuse-parsed.js'

const Schema = z.object({ id: z.string(), tags: z.array(z.string()), note: z.string().default('none') })

describe('reuseIfUnchanged', () => {
  it('returns the record when the parse equals it', () => {
    const record = { id: 'a', tags: ['x', 'y'], note: 'n' }
    const parsed = Schema.parse(record)
    expect(parsed).not.toBe(record)
    expect(reuseIfUnchanged(record, parsed)).toBe(record)
  })

  it('returns the parse when it added a default', () => {
    const record = { id: 'a', tags: [] }
    const parsed = Schema.parse(record)
    expect(reuseIfUnchanged(record, parsed)).toBe(parsed)
    expect(parsed.note).toBe('none')
  })

  it('returns the parse when it dropped an unknown key', () => {
    const record = { id: 'a', tags: [], note: 'n', extra: 1 }
    const parsed = Schema.parse(record)
    expect(reuseIfUnchanged(record, parsed)).toBe(parsed)
    expect('extra' in parsed).toBe(false)
  })
})
