// docketship#358: a stacked PR (a PR into a branch that is not the default branch) that says `Closes #N` has a `refs` edge to the story, so a change to the PR re-derives the story.
// The PR gets no `closes` edge: GitHub's closing list is empty for it, and merging it into a feature branch does not close the story.
import { describe, expect, it } from 'vitest'
import { prItem } from '../../../packages/hub/src/hub-records.js'
import type { MirrorPr } from '../../../src/github-mirror/types.js'

const pr = (body: string, baseRef: string): MirrorPr => ({
  number: 40, title: 'feat: x', state: 'open', draft: false, baseRef, headRef: 'story/7-x', headSha: 'a'.repeat(40), updatedAt: '2026-12-22T09:00:00Z', labels: [], checks: 'success',
  ext: { url: 'https://github.com/acme/app/pull/40', mergeable: 'MERGEABLE', closingIssues: [], body, reviewDecision: null, files: [], filesTruncated: false, author: 'dana-dev', authorIsBot: false },
})

describe('prItem edges for a stacked PR', () => {
  it('names the story a stacked PR closes with a refs edge and no closes edge', () => {
    expect(prItem('acme/app', pr('Closes #7', 'story/6-base'), 'develop').edges).toEqual([{ kind: 'refs', to: 'acme/app#7' }])
  })
  it('adds no edge for a PR into the default branch whose own closing list is empty', () => {
    expect(prItem('acme/app', pr('Closes #7', 'develop'), 'develop').edges).toEqual([])
  })
  it('adds no edge while the default branch is unknown', () => {
    expect(prItem('acme/app', pr('Closes #7', 'story/6-base'), null).edges).toEqual([])
  })
  it('lists a story once when the body also says refs for it', () => {
    expect(prItem('acme/app', pr('Closes #7\n\nrefs #7', 'story/6-base'), 'develop').edges).toEqual([{ kind: 'refs', to: 'acme/app#7' }])
  })
})
