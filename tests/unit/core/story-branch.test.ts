import { describe, expect, it } from 'vitest'
import { storyNumberOfBranch } from '../../../src/core/story-branch.ts'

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
