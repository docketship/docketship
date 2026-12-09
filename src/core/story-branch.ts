// The issue number a story branch names. Story threads name their branch `story/<ladder id>-<slug>`, and in a GitHub-tracker repo the ladder id is
// `<EPIC>-<issue number>` (`story/HUBLOAD-2646-a-since-read`) or the bare issue number (`story/2646-...`). docketship#2654: a bare-number-only match let
// `close-claimed` close #2646 while its PR on `story/HUBLOAD-2646-...` was open, and kept `closed-with-open-pr` from reopening it.
const STORY_BRANCH = /^story\/(?:[A-Z][A-Z0-9]*-)?(\d+)(?:-|$)/

export function storyNumberOfBranch(headRef: string): number | null {
  const match = STORY_BRANCH.exec(headRef)
  return match === null ? null : Number(match[1])
}
