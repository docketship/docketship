// docketship#3339: a thread id is `dk.<base64url(subject key)>.<uuid>`, and T3 keeps the id for good. After a repo rename, a configured alias maps the old slug in a decoded subject to the new one,
// so a thread launched before the rename still binds to its story's row.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { aliasSubject, parseRepoAliases, setRepoAliases } from '../../src/core/repo-alias.ts'
import { subjectOf as coreSubjectOf } from '../../src/core/work.ts'
import { subjectOf as launchSubjectOf, threadIdFor } from '../../src/launch/ids.ts'

const UUID = '0b6a2c1e-4f3d-4c6a-9d1e-2a3b4c5d6e7f'

beforeEach(() => setRepoAliases([]))
afterEach(() => setRepoAliases([]))

describe('repo aliases', () => {
  it('a subject keeps its old slug with no alias set', () => {
    expect(aliasSubject('story:docketship/docketship#12')).toBe('story:docketship/docketship#12')
  })

  it('both thread-id decoders return the new slug for an id minted under the old one', () => {
    const id = threadIdFor('story:docketship/docketship#12', UUID)
    setRepoAliases([{ from: 'docketship/docketship', to: 'docketship/docketship-dev' }])
    expect(coreSubjectOf(id)).toBe('story:docketship/docketship-dev#12')
    expect(launchSubjectOf(id)).toBe('story:docketship/docketship-dev#12')
  })

  it('an id minted under the new slug and an id of another repo decode as they are', () => {
    setRepoAliases([{ from: 'docketship/docketship', to: 'docketship/docketship-dev' }])
    expect(launchSubjectOf(threadIdFor('story:docketship/docketship-dev#3', UUID))).toBe('story:docketship/docketship-dev#3')
    expect(launchSubjectOf(threadIdFor('story:other/x#3', UUID))).toBe('story:other/x#3')
  })

  it('parseRepoAliases takes a list of from/to pairs and drops a malformed list', () => {
    expect(parseRepoAliases([{ from: 'a/b', to: 'a/c' }])).toEqual([{ from: 'a/b', to: 'a/c' }])
    expect(parseRepoAliases('nope')).toEqual([])
    expect(parseRepoAliases([{ from: 'a/b' }])).toEqual([])
  })
})
