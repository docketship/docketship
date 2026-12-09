// docketship#4406: a git step that dies on another `worktree add`'s half-written `commondir` runs again; any other failure throws at once.
import { describe, expect, it, vi } from 'vitest'
import { retryHalfWrittenWorktree } from '../../src/producer/common/git.js'

const HALF_WRITTEN = new Error('git worktree add -b story/8-story-8 /tmp/x refs/heads/main failed: fatal: failed to read .git/worktrees/7-story-7/commondir: Undefined error: 0')

describe('retryHalfWrittenWorktree', () => {
  it('returns the second attempt\'s result after one half-written-commondir failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const step = vi.fn<() => Promise<string>>().mockRejectedValueOnce(HALF_WRITTEN).mockResolvedValueOnce('made')
    await expect(retryHalfWrittenWorktree('the add', step)).resolves.toBe('made')
    expect(step).toHaveBeenCalledTimes(2)
  })

  it('throws any other git failure without running the step again', async () => {
    const step = vi.fn<() => Promise<string>>().mockRejectedValue(new Error("git worktree add failed: fatal: invalid reference: no-such-branch"))
    await expect(retryHalfWrittenWorktree('the add', step)).rejects.toThrow('invalid reference')
    expect(step).toHaveBeenCalledTimes(1)
  })

  it('throws the half-written-commondir failure after the third attempt', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const step = vi.fn<() => Promise<string>>().mockRejectedValue(HALF_WRITTEN)
    await expect(retryHalfWrittenWorktree('the add', step)).rejects.toBe(HALF_WRITTEN)
    expect(step).toHaveBeenCalledTimes(3)
  })
})
