// docketship#2273: the base ref `prepareWorktree` branches a new story worktree from when the project sets no baseBranch, for the two fallbacks tests/unit/worktree.test.ts does not run:
// the local develop branch when origin has none (and `git fetch origin` fails), and the ref origin's HEAD names when there is no develop at all.
// Ported from the bridge's start-worktree tests. Git is scripted; each unscripted call fails the run.
import { describe, expect, it, vi } from 'vitest'
import { prepareWorktree } from '../../src/launch/worktree.js'
import type { ScriptedGitResponse } from '../helpers/scripted-git.js'
import { recordingGit } from '../helpers/recording-git.js'

const ROOT = '/tmp/project-root'
const OPTION = { id: 'EP-4', title: 'Fallback base' }
const BRANCH = 'story/EP-4-fallback-base'
const DIR = `${ROOT}/.worktrees/ep-4-fallback-base`

/** Every git command a fresh worktree on a new branch runs, in order: the probes that pick the base, then `worktree add -b`. */
const script = (base: string, probes: Record<string, ScriptedGitResponse>) => ({
  'worktree prune': {},
  'worktree list --porcelain': { stdout: `worktree ${ROOT}\nHEAD aaa\nbranch refs/heads/main\n` },
  [`show-ref --verify --quiet refs/heads/${BRANCH}`]: { code: 1 },
  ...probes,
  [`worktree add -b ${BRANCH} ${DIR} ${base}`]: {},
})

describe('prepareWorktree with no configured baseBranch', () => {
  it('falls back to the local develop branch when origin has no develop and the fetch fails', async () => {
    const git = recordingGit(script('refs/heads/develop', {
      'fetch origin': { code: 128, stderr: "fatal: 'origin' does not appear to be a git repository" },
      'show-ref --verify --quiet refs/remotes/origin/develop': { code: 1 },
      'show-ref --verify --quiet refs/heads/develop': {},
    }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const result = await prepareWorktree(git, ROOT, OPTION)
      expect(result).toMatchObject({ dir: DIR, branch: BRANCH, worktreeCreated: true, branchCreated: true })
      expect(git.calls.at(-1)).toBe(`worktree add -b ${BRANCH} ${DIR} refs/heads/develop`)
    } finally {
      warn.mockRestore()
    }
  })

  it('falls back to the ref origin HEAD names when neither origin/develop nor a local develop exists', async () => {
    const git = recordingGit(script('refs/remotes/origin/main', {
      'fetch origin': {},
      'show-ref --verify --quiet refs/remotes/origin/develop': { code: 1 },
      'show-ref --verify --quiet refs/heads/develop': { code: 1 },
      'symbolic-ref refs/remotes/origin/HEAD': { stdout: 'refs/remotes/origin/main\n' },
    }))
    await prepareWorktree(git, ROOT, OPTION)
    expect(git.calls.at(-1)).toBe(`worktree add -b ${BRANCH} ${DIR} refs/remotes/origin/main`)
  })
})
