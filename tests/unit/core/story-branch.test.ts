import { describe, expect, it } from 'vitest'
import { prClosesStory, storyNumberOfBranch } from '../../../src/core/story-branch.ts'

describe('storyNumberOfBranch', () => {
  it('reads the issue number from a bare story branch', () => {
    expect(storyNumberOfBranch('story/2646-a-since-read')).toBe(2646)
    expect(storyNumberOfBranch('story/12')).toBe(12)
  })

  it('reads the issue number after an epic code (docketship#2654 was story/HUBLOAD-2646-...)', () => {
    expect(storyNumberOfBranch('story/HUBLOAD-2646-a-since-read-of-a-repo')).toBe(2646)
    expect(storyNumberOfBranch('story/E615-654-title')).toBe(654)
    expect(storyNumberOfBranch('story/LOOP-2610')).toBe(2610)
  })

  it('returns null for other branches', () => {
    expect(storyNumberOfBranch('fix/2646-thing')).toBeNull()
    expect(storyNumberOfBranch('story/hubload-2646-x')).toBeNull()
    expect(storyNumberOfBranch('story/HUBLOAD-x')).toBeNull()
    expect(storyNumberOfBranch('develop')).toBeNull()
  })
})

// docketship#346: two PRs of a private repo sat on `story/E865-<N>-` branches with `Refs #N` bodies; the branch alone made them close the story.
describe('prClosesStory', () => {
  const REPO = 'acme/app'
  it('closes the story by its closing list, a closing keyword, or its branch', () => {
    expect(prClosesStory({ headRef: 'feature/x', body: '', closes: ['story:acme/app#5'] }, REPO, 5)).toBe(true)
    expect(prClosesStory({ headRef: 'feature/x', body: 'Fixes #5' }, REPO, 5)).toBe(true)
    expect(prClosesStory({ headRef: 'story/E865-5-the-list', body: '' }, REPO, 5)).toBe(true)
  })

  it('does not close a story its body names on a Refs or Part of line, whatever the branch', () => {
    expect(prClosesStory({ headRef: 'story/E865-5-the-list', body: 'Builds the list.\n\nRefs #5' }, REPO, 5)).toBe(false)
    expect(prClosesStory({ headRef: 'story/5-the-list', body: '- part of acme/app#5' }, REPO, 5)).toBe(false)
  })

  it('still closes when the body also has a closing keyword, or the Refs line names another story', () => {
    expect(prClosesStory({ headRef: 'story/E865-5-the-list', body: 'Refs #5\nCloses #5' }, REPO, 5)).toBe(true)
    expect(prClosesStory({ headRef: 'story/E865-5-the-list', body: 'Refs #6' }, REPO, 5)).toBe(true)
  })

  it('does not close another story', () => {
    expect(prClosesStory({ headRef: 'story/E865-55-other', body: 'Closes #6' }, REPO, 5)).toBe(false)
  })
})
