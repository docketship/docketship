// docketship#53: a PR that links its story with "refs #N" has an empty `closes`, so the page row names the story in `refs`.
import { describe, expect, it } from 'vitest'
import { refsOf } from '../../packages/hub/src/rows/issue-body-summary.js'

describe('refsOf', () => {
  it('reads "refs #N" as a ref in the PR’s own repo', () => {
    expect(refsOf('refs #25\n\nSends the invite.', 'acme/app')).toEqual(['acme/app#25'])
  })
  it('reads "Ref owner/repo#N" and keeps the repo it names', () => {
    expect(refsOf('Ref other/lib#7 and more', 'acme/app')).toEqual(['other/lib#7'])
  })
  it('lists each ref once, in order', () => {
    expect(refsOf('Refs #25\nrefs #26\nrefs #25', 'acme/app')).toEqual(['acme/app#25', 'acme/app#26'])
  })
  it('ignores a closing keyword and a bare number', () => {
    expect(refsOf('Closes #25. See #26.', 'acme/app')).toEqual([])
  })
  it('ignores a ref inside a fenced block', () => {
    expect(refsOf('```\nrefs #25\n```\n', 'acme/app')).toEqual([])
  })
})
