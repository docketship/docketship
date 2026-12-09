// docketship#4074 (reqts/lessons.md § Counters): a merged story PR credits `helped` to each lesson the story's brief carried. The event is a merged `pull_request` delivery (`createHubGithub`'s `onMerged`).
// The PR must have no `CHANGES_REQUESTED` review by a person, no review comment by a person and no failed check on its head. The credit is per story: the store appends a `helped` event naming the story,
// so a redelivered webhook, a second PR of the story or a second launch that carried the lesson changes nothing. A lesson the story's launches did not carry is never credited (`carriedFor`).
import { storyKeyOf } from '../../../src/core/model.ts'
import { closingIssuesFromBody } from '../../../src/github-mirror/closing-keywords.ts'
import type { LessonStore } from '../../../src/ports/lesson-store.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import type { MergedPr } from './issue-stale.ts'

/** What the merge gate reads from a merged PR. `human` is a GitHub user of type `User`; an App or a bot is not. */
export interface MergedPrFacts {
  reviews: Array<{ state: string; human: boolean }>
  /** The PR's inline review comments. */
  comments: Array<{ human: boolean }>
  /** The names of the checks whose latest run on the PR's head failed. */
  failedChecks: string[]
}

/** Reads a merged PR's facts. */
export type MergedPrFactsReader = (repo: string, number: number) => Promise<MergedPrFacts>

export interface LessonCreditOptions {
  lessons: Pick<LessonStore, 'carriedFor' | 'credit'>
  /** The PR's facts. A throw leaves every story of the PR uncredited, so a redelivery tries again. */
  facts: MergedPrFactsReader
  now: () => number
  warn?: (message: string) => void
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** True when the PR merged with no review friction: the condition under which a carried lesson counts as helpful. */
const mergedClean = (facts: MergedPrFacts): boolean =>
  !facts.reviews.some((review) => review.human && review.state === 'CHANGES_REQUESTED') && !facts.comments.some((comment) => comment.human) && facts.failedChecks.length === 0

export function createLessonCredit(options: LessonCreditOptions): { onMerged(pr: MergedPr): Promise<void> } {
  const warn = options.warn ?? (() => undefined)
  return {
    async onMerged(pr) {
      try {
        const stories = closingIssuesFromBody(pr.body, pr.repo).map((number) => storyKeyOf(pr.repo, number)).filter((story) => options.lessons.carriedFor(story).length > 0)
        // Nothing carried a lesson into a story this PR closes: the PR's facts are not read.
        if (stories.length === 0) return
        if (!mergedClean(await options.facts(pr.repo, pr.number))) return
        for (const story of stories) options.lessons.credit(story, { now: options.now() })
      } catch (error) {
        warn(`lessons: crediting PR #${pr.number} of ${pr.repo} failed: ${errorText(error)}`)
      }
    },
  }
}

/** The check conclusions that count as a failure on a head. A cancelled run is a superseded one, not a failure. */
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure'])

/** Reads a merged PR's facts through `gh api`: its reviews, its inline review comments and the latest check run of each check on its head sha. */
export function ghMergedPrFacts(gh: Pick<GitHubPort, 'run'>): MergedPrFactsReader {
  const lines = async (repo: string, path: string, jq: string): Promise<string[]> =>
    (await gh.run(['api', '--paginate', path, '--jq', jq], { repo })).stdout.split('\n').filter((line) => line !== '')
  return async (repo, number) => {
    const reviews = (await lines(repo, `repos/${repo}/pulls/${number}/reviews`, '.[] | [.state, .user.type] | @tsv')).map((line) => {
      const [state = '', type = ''] = line.split('\t')
      return { state, human: type === 'User' }
    })
    const comments = (await lines(repo, `repos/${repo}/pulls/${number}/comments`, '.[].user.type')).map((type) => ({ human: type === 'User' }))
    const [sha] = await lines(repo, `repos/${repo}/pulls/${number}`, '.head.sha')
    if (sha === undefined) throw new Error(`PR #${number} of ${repo} names no head sha`)
    const failedChecks = (await lines(repo, `repos/${repo}/commits/${sha}/check-runs?filter=latest`, '.check_runs[] | [.conclusion, .name] | @tsv'))
      .map((line) => line.split('\t'))
      .filter(([conclusion]) => FAILED_CONCLUSIONS.has(conclusion ?? ''))
      .map(([, name]) => name ?? '')
    return { reviews, comments, failedChecks }
  }
}
