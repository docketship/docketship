// docketship#4885 (reqts/self-healing.md): invariant `epic-closed-unverified`. docketship#4857 stopped the hub's own paths from closing an epic with no passed verify run (`close-epic` needs one, `closeLinked`
// skips an epic), but GitHub closes an epic itself when a PR that says `Closes #<epic>` merges into the default branch. The event is a story close (a webhook `issues closed` delivery, or the hub's own close).
// The check reads the issue live in one GraphQL call: its state, its labels, and the `closer` of its newest ClosedEvent. A `closer` that is a pull request means GitHub closed the epic from that merge.
// An owner's close and the hub's `close-epic` have no closer, so they stay closed; a commit closer is not a merged PR and stays closed. A closed epic of the merge kind reopens through the hub's `gh` with one
// comment that names the PR, in the heal runner (once per epic per 24 h, `key` the PR). It never merges, never closes a PR and never edits a body. This module owns no timer.
import { HEAL_INVARIANTS } from '../../../src/core/heal.ts'
import { prKeyOf, storyKeyOf } from '../../../src/core/model.ts'
import { isEpic } from '../../../src/producer/issue-graph/classify.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import type { ClosedStory } from './closed-with-open-pr.ts'
import type { HubHeal } from './heal.ts'

export interface EpicClosedUnverifiedOptions {
  heal: Pick<HubHeal, 'run'>
  /** The hub's `gh`. */
  gh: Pick<GitHubPort, 'run'>
  /** True while the store names this hub the github class's owner. Absent: the caller vouches for it. */
  holds?: () => Promise<boolean>
  warn?: (message: string) => void
}

export interface EpicClosedUnverified {
  /** Runs the check for an issue that just closed. A failure is logged and never thrown. */
  onStoryClosed(story: ClosedStory): Promise<void>
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const EPIC_CLOSER_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      state
      labels(first: 50) { nodes { name } }
      timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) { nodes { ... on ClosedEvent { closer { __typename ... on PullRequest { number repository { nameWithOwner } } } } } }
    }
  }
}`

interface IssueRead {
  data?: {
    repository?: {
      issue?: {
        state?: unknown
        labels?: { nodes?: Array<{ name?: unknown }> }
        timelineItems?: { nodes?: Array<{ closer?: { __typename?: unknown; number?: unknown; repository?: { nameWithOwner?: unknown } } | null }> }
      } | null
    }
  }
}

/** The merged PR that closed epic `number` (its repo and number), or null: the epic is open, is no epic, or closed with no PR closer. A failed read throws. */
async function mergedPrCloserOfEpic(gh: Pick<GitHubPort, 'run'>, repo: string, number: number): Promise<{ repo: string; number: number } | null> {
  const [owner = '', name = ''] = repo.split('/')
  const args = ['api', 'graphql', '-f', `query=${EPIC_CLOSER_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`]
  const issue = (JSON.parse((await gh.run(args, { repo })).stdout) as IssueRead).data?.repository?.issue
  if (issue === undefined || issue === null || issue.state !== 'CLOSED') return null
  if (!isEpic((issue.labels?.nodes ?? []).flatMap((label) => (typeof label.name === 'string' ? [label.name] : [])))) return null
  const closer = issue.timelineItems?.nodes?.[0]?.closer
  if (closer === undefined || closer === null || closer.__typename !== 'PullRequest' || typeof closer.number !== 'number') return null
  const prRepo = closer.repository?.nameWithOwner
  return { repo: typeof prRepo === 'string' ? prRepo : repo, number: closer.number }
}

/** The comment the reopened epic carries. A PR of another repo is named with its repo. */
const commentFor = (repo: string, pr: { repo: string; number: number }): string => {
  const ref = pr.repo.toLowerCase() === repo.toLowerCase() ? `#${pr.number}` : `${pr.repo}#${pr.number}`
  return `Reopened by the hub's self-heal: PR ${ref} merged and GitHub closed this epic from its closing keyword, but no epic verification run passed. The epic closes after a passed verification run, or when the owner closes it by hand.`
}

export function createEpicClosedUnverified(options: EpicClosedUnverifiedOptions): EpicClosedUnverified {
  const warn = options.warn ?? (() => undefined)
  return {
    async onStoryClosed(story) {
      try {
        if (options.holds !== undefined && !(await options.holds())) return
        const pr = await mergedPrCloserOfEpic(options.gh, story.repo, story.number)
        if (pr === null) return
        await options.heal.run(
          { subject: storyKeyOf(story.repo, story.number), invariant: 'epic-closed-unverified', cause: prKeyOf(pr.repo, pr.number), reversal: HEAL_INVARIANTS['epic-closed-unverified']?.reversal ?? '' },
          async () => void (await options.gh.run(['issue', 'reopen', String(story.number), '--repo', story.repo, '--comment', commentFor(story.repo, pr)], { repo: story.repo })),
        )
      } catch (error) {
        warn(`hub heal: epic-closed-unverified for ${story.repo}#${story.number} failed: ${errorText(error)}`)
      }
    },
  }
}
