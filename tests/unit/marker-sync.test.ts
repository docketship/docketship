import { describe, expect, it } from 'vitest'
import { planMarkerFix } from '../../src/github-writes/marker-sync.js'

const BODY = '## Done when\n\n- `test:` it works\n'
const withMarker = (status: string, tail = '') => `${BODY}\nEpic: o/r#1\n<!-- conductor: {"status":"${status}"} -->\n${tail}`

describe('planMarkerFix', () => {
  it('closed issue: any marker other than done or dropped, a missing one, and an unparseable one are rewritten to done', () => {
    expect(planMarkerFix({ state: 'closed', stateReason: 'completed', body: withMarker('active'), comments: [] })).toBe('done')
    expect(planMarkerFix({ state: 'closed', stateReason: 'completed', body: BODY, comments: [] })).toBe('done')
    expect(planMarkerFix({ state: 'closed', stateReason: null, body: `${BODY}<!-- conductor: {nope -->`, comments: [] })).toBe('done')
  })

  it('closed issue: not_planned and duplicate write dropped', () => {
    expect(planMarkerFix({ state: 'closed', stateReason: 'not_planned', body: withMarker('ready'), comments: [] })).toBe('dropped')
    expect(planMarkerFix({ state: 'closed', stateReason: 'duplicate', body: withMarker('active'), comments: [] })).toBe('dropped')
  })

  it('closed issue: a done or dropped marker stays as written', () => {
    expect(planMarkerFix({ state: 'closed', stateReason: 'completed', body: withMarker('done'), comments: [] })).toBeNull()
    expect(planMarkerFix({ state: 'closed', stateReason: 'completed', body: withMarker('dropped'), comments: [] })).toBeNull()
  })

  it('open issue: a done or dropped marker is removed, any other marker or none stays', () => {
    expect(planMarkerFix({ state: 'open', stateReason: 'reopened', body: withMarker('done'), comments: [] })).toBe('remove')
    expect(planMarkerFix({ state: 'open', stateReason: null, body: withMarker('dropped'), comments: [] })).toBe('remove')
    expect(planMarkerFix({ state: 'open', stateReason: null, body: withMarker('active'), comments: [] })).toBeNull()
    expect(planMarkerFix({ state: 'open', stateReason: null, body: BODY, comments: [] })).toBeNull()
  })
})

describe('planMarkerFix with a status comment (#897)', () => {
  const comment = (status: string) => ({ id: 1, body: `<!-- docketship:status {"status":"${status}"} -->` })

  it('reads the status comment before the legacy body marker', () => {
    expect(planMarkerFix({ state: 'closed', stateReason: 'completed', body: withMarker('active'), comments: [comment('done')] })).toBeNull()
    expect(planMarkerFix({ state: 'closed', stateReason: 'completed', body: withMarker('done'), comments: [comment('active')] })).toBe('done')
    expect(planMarkerFix({ state: 'open', stateReason: null, body: BODY, comments: [comment('dropped')] })).toBe('remove')
  })
})
