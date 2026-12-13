// docketship#2610 (reqts/self-healing.md): invariant `closed-with-open-pr`. `close-claimed` closed 17 docketship stories while their PRs were open, because a PR delivered by webhook carried no closing
// list. The events are the hub's own story close (`onStoryClosed` of the github class) and a webhook `issues closed` delivery (`onIssueClosed` of the hub's github). The check reads the open PRs in the store:
// one names the story when its closing list, its body (`Closes #N`) or its head branch (`story/<N>-...`) says so. Before it writes, it reads that PR live, because GitHub sends `issues closed` and
// `pull_request closed` for a merge together and the mirror may hold the first only. A PR still open means the story reopens through the hub's `gh`, with one comment, in the heal runner (once per story
// per 24 h, `key` the PR). This is the one GitHub write the spec's "Builds on" section approves. It never merges, never closes a PR and never edits a body. This module owns no timer.
// The second event is a webhook `pull_request opened` delivery (`onPrOpened`): a thread opens its PR and settles within a minute, so `close-claimed` can close the story before the PR reaches the
// store, and the check above finds nothing. The opened PR names its stories by closing keywords in its body and by its head branch (same repo). Each one is read live (`gh issue view`); only a story
// closed `COMPLETED` reopens (a `NOT_PLANNED` close is a human or cleanup decision), with the same comment and cause `pr:<repo>#<n>`. A promotion PR is skipped.
// docketship#3856: two open PRs can name one story, and one merges first. The merge closes the story and the other PR stays open, so both events above found a PR and reopened a story that was done.
// Both events now read the story's `closedByPullRequestsReferences` (the store holds open PRs only) and each PR's live state; a merged PR among them means the story closed by delivery and nothing reopens.
// A story a thread closed by hand while its own PR is still open has no merged PR, and still reopens.
import { HEAL_INVARIANTS } from '../../../src/core/heal.ts'
import { prKeyOf, storyKeyOf, type PrSnapshot } from '../../../src/core/model.ts'
import { closingIssuesFromBody } from '../../../src/github-mirror/closing-keywords.ts'
import { storyNumberOfBranch } from '../../../src/core/story-branch.ts'
import { isPromotionPr } from '../../../src/core/facts.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import type { HubHeal } from './heal.ts'
import type { OpenedPr } from './promotion-cap.ts'

export interface ClosedStory {
  repo: string
  number: number
}

export interface ClosedWithOpenPrOptions {
  heal: Pick<HubHeal, 'run'>
  /** The open PRs as the store holds them (the mirror's snapshot). */
  github(): Promise<{ prs: readonly PrSnapshot[] }>
  /** The hub's `gh`. */
  gh: Pick<GitHubPort, 'run'>
  /** True while the store names this hub the github class's owner. Absent: the caller vouches for it. */
  holds?: () => Promise<boolean>
  warn?: (message: string) => void
}

export interface ClosedWithOpenPr {
  /** Runs the check for a story that just closed. A failure is logged and never thrown. */
  onStoryClosed(story: ClosedStory): Promise<void>
  /** Reopens each story a just-opened PR closes that is already closed `COMPLETED`. A failure is logged and never thrown. */
  onPrOpened(pr: OpenedPr): Promise<void>
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** The comment the reopened story carries. */
const commentFor = (pr: PrSnapshot): string => `Reopened by the hub's self-heal: PR #${pr.number} is open and closes this story. Close it again by merging or closing that PR.`

/** The open PR of `repo` that closes story `number`: by its closing list, its body, or a `story/<N>-` or `story/<EPIC>-<N>-` head branch. */
function prClosing(prs: readonly PrSnapshot[], repo: string, number: number): PrSnapshot | undefined {
  const story = storyKeyOf(repo, number)
  return prs.find((pr) => {
    if (pr.repo.toLowerCase() !== repo.toLowerCase()) return false
    if (pr.closes.includes(story) || closingIssuesFromBody(pr.body, repo).includes(number)) return true
    return storyNumberOfBranch(pr.headRef) === number
  })
}

interface ClosedByRef {
  number?: unknown
  repository?: { name?: unknown; owner?: { login?: unknown } }
}

/** The number of a merged PR that closes story `number`, or null when none merged: the story closed because that PR merged, whatever PR is still open beside it. A failed read throws. */
export async function mergedPrClosing(gh: Pick<GitHubPort, 'run'>, repo: string, number: number): Promise<number | null> {
  return (await mergedPrRefClosing(gh, repo, number))?.number ?? null
}

/** {@link mergedPrClosing} with the merged PR's own repo, which a cross-repo close names, and its merge time (docketship#172; null when GitHub answers none). */
export async function mergedPrRefClosing(gh: Pick<GitHubPort, 'run'>, repo: string, number: number): Promise<{ repo: string; number: number; mergedAt: string | null } | null> {
  const read = JSON.parse((await gh.run(['issue', 'view', String(number), '--repo', repo, '--json', 'closedByPullRequestsReferences'], { repo })).stdout) as { closedByPullRequestsReferences?: ClosedByRef[] }
  for (const ref of read.closedByPullRequestsReferences ?? []) {
    if (typeof ref.number !== 'number') continue
    const owner = ref.repository?.owner?.login
    const name = ref.repository?.name
    const prRepo = typeof owner === 'string' && typeof name === 'string' ? `${owner}/${name}` : repo
    const live = JSON.parse((await gh.run(['pr', 'view', String(ref.number), '--repo', prRepo, '--json', 'state,mergedAt'], { repo: prRepo })).stdout) as { state?: unknown; mergedAt?: unknown }
    if (live.state === 'MERGED') return { repo: prRepo, number: ref.number, mergedAt: typeof live.mergedAt === 'string' ? live.mergedAt : null }
  }
  return null
}

export function createClosedWithOpenPr(options: ClosedWithOpenPrOptions): ClosedWithOpenPr {
  const warn = options.warn ?? (() => undefined)
  const mergedPrCloses = async (repo: string, number: number): Promise<boolean> => (await mergedPrClosing(options.gh, repo, number)) !== null
  return {
    async onStoryClosed(story) {
      try {
        const found = prClosing((await options.github()).prs, story.repo, story.number)
        if (found === undefined) return
        if (options.holds !== undefined && !(await options.holds())) return
        // The mirror's PR may be stale: a merge reports `issues closed` beside `pull_request closed`, in either order.
        const live = JSON.parse((await options.gh.run(['pr', 'view', String(found.number), '--repo', story.repo, '--json', 'state'], { repo: story.repo })).stdout) as { state?: unknown }
        if (live.state !== 'OPEN') return
        if (await mergedPrCloses(story.repo, story.number)) return
        await options.heal.run(
          { subject: storyKeyOf(story.repo, story.number), invariant: 'closed-with-open-pr', cause: found.key, reversal: HEAL_INVARIANTS['closed-with-open-pr']?.reversal ?? '' },
          async () => void (await options.gh.run(['issue', 'reopen', String(story.number), '--repo', story.repo, '--comment', commentFor(found)], { repo: story.repo })),
        )
      } catch (error) {
        warn(`hub heal: closed-with-open-pr for ${story.repo}#${story.number} failed: ${errorText(error)}`)
      }
    },
    async onPrOpened(pr) {
      // A promotion PR's body lists the stories it ships, all of them closed on purpose.
      if (isPromotionPr(pr)) return
      const numbers = [...new Set([...closingIssuesFromBody(pr.body ?? '', pr.repo), ...[storyNumberOfBranch(pr.headRef)].filter((n): n is number => n !== null)])]
      for (const number of numbers) {
        try {
          if (options.holds !== undefined && !(await options.holds())) return
          const issue = JSON.parse((await options.gh.run(['issue', 'view', String(number), '--repo', pr.repo, '--json', 'state,stateReason'], { repo: pr.repo })).stdout) as { state?: unknown; stateReason?: unknown }
          if (issue.state !== 'CLOSED' || issue.stateReason !== 'COMPLETED') continue
          if (await mergedPrCloses(pr.repo, number)) continue
          const cause = prKeyOf(pr.repo, pr.number)
          const comment = `Reopened by the hub's self-heal: PR #${pr.number} is open and closes this story. Close it again by merging or closing that PR.`
          await options.heal.run(
            { subject: storyKeyOf(pr.repo, number), invariant: 'closed-with-open-pr', cause, reversal: HEAL_INVARIANTS['closed-with-open-pr']?.reversal ?? '' },
            async () => void (await options.gh.run(['issue', 'reopen', String(number), '--repo', pr.repo, '--comment', comment], { repo: pr.repo })),
          )
        } catch (error) {
          warn(`hub heal: closed-with-open-pr for ${pr.repo}#${number} (PR #${pr.number} opened) failed: ${errorText(error)}`)
        }
      }
    },
  }
}
