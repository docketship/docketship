// The issue number a story branch names. Story threads name their branch `story/<ladder id>-<slug>`, and in a GitHub-tracker repo the ladder id is
// `<EPIC>-<issue number>` (`story/HUBLOAD-2646-a-since-read`) or the bare issue number (`story/2646-...`). docketship#2654: a bare-number-only match let
// `close-claimed` close #2646 while its PR on `story/HUBLOAD-2646-...` was open, and kept `closed-with-open-pr` from reopening it.
import { bodyLinksIssueOpen, closingIssuesFromBody } from '../github-mirror/closing-keywords.js'

const STORY_BRANCH = /^story\/(?:[A-Z][A-Z0-9]*-)?(\d+)(?:-|$)/

export function storyNumberOfBranch(headRef: string): number | null {
  const match = STORY_BRANCH.exec(headRef)
  return match === null ? null : Number(match[1])
}

/**
 * True when a PR of `repo` closes story `number`: its closing list (`story:<repo>#<N>` keys) or a closing keyword in its body names the story, or its head branch names the story
 * ({@link storyNumberOfBranch}) and its body does not name it on a `Refs` or `Part of` line. docketship#346: PRs on `story/E865-<N>-` branches whose bodies said `Refs #N` matched by
 * branch alone, and `closed-with-open-pr` reopened two stories the owner had closed.
 */
export function prClosesStory(pr: { headRef: string; body: string; closes?: readonly string[] }, repo: string, number: number): boolean {
  if (pr.closes?.includes(`story:${repo}#${number}`) === true || closingIssuesFromBody(pr.body, repo).includes(number)) return true
  return storyNumberOfBranch(pr.headRef) === number && !bodyLinksIssueOpen(pr.body, repo, number)
}
