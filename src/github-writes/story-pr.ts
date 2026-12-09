// Which PR is a story's own, and whether a changed file falls under a cited path. `story related` and `story edges` share both.
import { storyNumberOfBranch } from '../core/story-branch.js'

/** The story's own PR: its branch is story/<N>-... or story/<prefix>-<N>-..., or its body closes #N. */
export const isOwnPr = (pr: { headRefName: string; body: string | null }, number: number): boolean =>
  storyNumberOfBranch(pr.headRefName) === number || new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?) #${number}\\b`, 'i').test(pr.body ?? '')

/** True when `changed` is `cited`, or sits under it as a directory. */
export const touches = (changed: string, cited: string): boolean => changed === cited || changed.startsWith(cited.endsWith('/') ? cited : `${cited}/`)
