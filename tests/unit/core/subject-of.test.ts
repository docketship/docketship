// docketship#2787: `subjectOf` answers the same for a thread id however often it is asked (the hub binds every thread on every pass).
import { describe, expect, it } from 'vitest'
import { subjectOf, threadIdFor } from '../../../src/core/work.js'

const UUID = '0b7a1e52-58c1-4b8e-9d55-2f1f8b8c1a01'

describe('subjectOf', () => {
  it.each(['story:docketship/docketship#2787', 'pr:acme/widgets#7', 'epic:Example-Org/example-app#865', 'env:alpha', 'story:acme/wïdgets-ü#1', 'story:acme/emoji-🚀#12'])('reads %s back from its thread id, on every ask', (subject) => {
    const id = threadIdFor(subject, UUID)
    expect(subjectOf(id)).toBe(subject)
    expect(subjectOf(id)).toBe(subject)
  })

  it.each([
    ['a plain T3 id', 'thread-1'],
    ['a dk. id with two parts', 'dk.c3Rvcnk6YS9iIzE'],
    ['a dk. id with an empty uuid', 'dk.c3Rvcnk6YS9iIzE.'],
    ['a character outside the alphabet', 'dk.c3Rvcnk6YS9i+zE.u'],
    ['a length no encoder makes', 'dk.c3Rvc.u'],
    ['bytes that are not UTF-8', 'dk._w.u'],
    ['a decoded text with no subject shape', `dk.${'aGVsbG8'}.u`],
  ])('reads null for %s, on every ask', (_what, id) => {
    expect(subjectOf(id)).toBeNull()
    expect(subjectOf(id)).toBeNull()
  })

  it('answers each of many ids as its own subject', () => {
    const subjects = Array.from({ length: 3000 }, (_, i) => `story:acme/widgets#${i}`)
    const ids = subjects.map((s, i) => threadIdFor(s, `${UUID}-${i}`))
    for (let pass = 0; pass < 2; pass++) expect(ids.map(subjectOf)).toEqual(subjects)
  })
})
