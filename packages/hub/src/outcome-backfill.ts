// docketship#4079: `docketship lesson compact --closed` folds the stories that closed before the hub folded them on the close event (reqts/lessons.md § Whole-world operations: an explicit command, run once).
// The hub's mirror does not hold every closed issue, so this reads them from GitHub over REST, 100 a page, with each repo's merged PRs in the same way. It writes one body a second. A rate limit stops
// the run with its counts; a folded body holds nothing more to fold, so the next run continues where this one stopped.
// docketship#4451: before any body write, every closed story's `owner:` item accepted only under an old key gets a new-key accept comment (review-item-rekey.ts).
import { compactBody, hasLogSection } from '../../../src/core/story-outcome.ts'
import { isPromotionPr } from '../../../src/core/facts.ts'
import { storyNumberOfBranch } from '../../../src/core/story-branch.ts'
import { closingIssuesFromBody } from '../../../src/github-mirror/closing-keywords.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { foldStoryBody, readStoryIssue, storyIssueOf } from './story-outcome-fold.ts'
import { planRekey, postAcceptance, reviewItemsOf, type RekeyPlan } from './review-item-rekey.ts'

export interface OutcomeBackfillOptions {
  repos: readonly string[]
  dryRun: boolean
  /** docketship#4515: wait out a rate limit and retry the story it stopped at, instead of stopping the run. */
  waitOnRateLimit?: boolean
  /** Stops after the re-key pass: no body is written, and the exit code is 0 only when no item remains un-accepted. It fits the post-merge runner's time limit, which a full fold does not. */
  rekeyOnly: boolean
  /** `gh` for one repo, on its App token when the hub holds one. Asked before each call, so a long run takes a fresh token. */
  ghFor: (repo: string) => Promise<Pick<GitHubPort, 'run'>>
  sleep: (ms: number) => Promise<void>
  out: (line: string) => void
  err: (line: string) => void
}

const PAGE = 100
/** GitHub asks for at least a second between writes. */
const WRITE_GAP_MS = 1000
const RATE_LIMITED = /rate.?limit|abuse detection/i
/** docketship#4515: with `waitOnRateLimit`, the first wait after a rate limit; each further wait on the same story doubles, up to {@link RATE_WAIT_MAX_MS}. */
const RATE_WAIT_FIRST_MS = 60_000
const RATE_WAIT_MAX_MS = 15 * 60_000
/** Waits on one story before the run stops with its counts (about 2.5 hours at the longest wait). */
const RATE_WAIT_LIMIT = 12

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

async function readPages<T>(options: OutcomeBackfillOptions, repo: string, path: string): Promise<T[]> {
  const all: T[] = []
  for (let page = 1; ; page += 1) {
    const gh = await options.ghFor(repo)
    const read = JSON.parse((await gh.run(['api', `repos/${repo}/${path}&per_page=${PAGE}&page=${page}`], { repo })).stdout) as T[]
    all.push(...read)
    if (read.length < PAGE) return all
  }
}

interface RestPull {
  number: number
  body: string | null
  merged_at: string | null
  head: { ref: string }
  base: { ref: string }
}

/** The merged PR of each story: one whose body closes it, else one on its story branch; the latest merge when several. A promotion PR lists stories it ships and closes none of them. */
async function mergedPrs(options: OutcomeBackfillOptions, repo: string): Promise<Map<number, number>> {
  const pulls = await readPages<RestPull>(options, repo, 'pulls?state=closed')
  const merged = pulls
    .filter((pr) => pr.merged_at !== null && !isPromotionPr({ headRef: pr.head.ref, baseRef: pr.base.ref }))
    .sort((a, b) => (a.merged_at as string).localeCompare(b.merged_at as string))
  const byStory = new Map<number, number>()
  for (const pr of merged) {
    const story = storyNumberOfBranch(pr.head.ref)
    if (story !== null) byStory.set(story, pr.number)
  }
  for (const pr of merged) for (const story of closingIssuesFromBody(pr.body ?? '', repo)) byStory.set(story, pr.number)
  return byStory
}

interface Candidate {
  repo: string
  number: number
}

/** A closed story with an `owner:` item, as the list read held it. */
interface OwnedStory extends Candidate {
  body: string
  commented: boolean
}

/** Every closed story that holds a log section, sorted by what a run would do with it. */
async function survey(options: OutcomeBackfillOptions) {
  const found = { sections: 0, openOnly: 0, held: 0, change: [] as Candidate[], owned: [] as OwnedStory[] }
  for (const repo of options.repos) {
    const issues = await readPages<{ number: number; comments?: number } & Parameters<typeof storyIssueOf>[0]>(options, repo, 'issues?state=closed&sort=created&direction=asc')
    for (const raw of [...issues].sort((a, b) => a.number - b.number)) {
      const issue = storyIssueOf(raw)
      if (!issue.closed || !issue.story) continue
      if (reviewItemsOf(issue.body).length > 0) found.owned.push({ repo, number: raw.number, body: issue.body, commented: raw.comments !== 0 })
      if (!hasLogSection(issue.body)) continue
      found.sections += 1
      const result = compactBody(issue.body, { pr: null })
      if (result.kind === 'folded') found.change.push({ repo, number: raw.number })
      else if (result.kind === 'held') found.held += 1
      else found.openOnly += 1
    }
  }
  return found
}

interface RekeyRun {
  /** New-key accept comments posted, or on a dry run the ones a run would post. */
  done: number
  /** Items still accepted only under an old key: a failed read or post, or a body marker nothing explains. */
  remain: number
  /** Stories a further run must re-key, whose bodies this run leaves alone. */
  failed: Set<string>
  /** A rate limit stopped the pass, so unchecked stories may hold an old key and no body is written. */
  limited: boolean
}

const keyOf = ({ repo, number }: Candidate): string => `${repo}#${number}`

async function rekeyClosedStories(options: OutcomeBackfillOptions, stories: readonly OwnedStory[]): Promise<RekeyRun> {
  const run: RekeyRun = { done: 0, remain: 0, failed: new Set(), limited: false }
  for (const story of stories) {
    const { repo, number } = story
    let plan: RekeyPlan | undefined
    let posted = 0
    try {
      plan = await planRekey(await options.ghFor(repo), repo, number, story.body, story.commented)
      if (plan.untraced > 0) options.err(`${keyOf(story)} holds ${plan.untraced} accept marker(s) that no revision of its body explains; read the issue and accept the item again`)
      run.remain += plan.untraced
      if (options.dryRun) {
        run.done += plan.rekey.length
        continue
      }
      for (const text of plan.rekey) {
        await postAcceptance(await options.ghFor(repo), repo, number, text)
        posted += 1
        run.done += 1
        await options.sleep(WRITE_GAP_MS)
      }
    } catch (error) {
      run.failed.add(keyOf(story))
      run.remain += plan === undefined ? 1 : plan.rekey.length - posted
      if (RATE_LIMITED.test(message(error))) {
        options.err(`GitHub rate limit at ${keyOf(story)}; no body was written. Run the command again after it resets: ${message(error)}`)
        run.limited = true
        break
      }
      options.err(`${keyOf(story)} was not re-keyed: ${message(error)}`)
    }
  }
  return run
}

/** The exit code: 0 when nothing a further run would change remains. */
export async function compactClosedStories(options: OutcomeBackfillOptions): Promise<number> {
  let found: Awaited<ReturnType<typeof survey>>
  try {
    found = await survey(options)
  } catch (error) {
    options.err(`could not list the closed stories, so nothing was written: ${message(error)}`)
    return 1
  }
  const rekey = await rekeyClosedStories(options, found.owned)
  if (options.dryRun) {
    options.out(`${found.sections} closed stories with a Guesses or Parked section`)
    options.out(`${found.change.length} would change, ${found.openOnly} hold only open parked bullets, ${found.held} held because a review item would change`)
    options.out(`would re-key ${rekey.done} old-key accepted items; ${rekey.remain} cannot be re-keyed`)
    return rekey.failed.size === 0 ? 0 : 1
  }
  options.out(`re-keyed ${rekey.done} old-key accepted items; ${rekey.remain} remain un-accepted`)
  if (options.rekeyOnly) return rekey.remain === 0 ? 0 : 1
  const prs = new Map<string, Map<number, number>>()
  let compacted = 0
  /** Stories that need no write after all: reopened, or folded by the hub since the list. */
  let gone = 0
  let stopped = false
  for (const { repo, number } of rekey.limited ? [] : found.change) {
    if (rekey.failed.has(keyOf({ repo, number }))) continue
    for (let waits = 0; !stopped; ) {
      try {
        let merged = prs.get(repo)
        if (merged === undefined) prs.set(repo, (merged = await mergedPrs(options, repo)))
        const gh = await options.ghFor(repo)
        const issue = await readStoryIssue(gh, repo, number)
        const result = compactBody(issue.body, { pr: merged.get(number) ?? null })
        if (!issue.closed || result.kind !== 'folded') {
          gone += 1
          break
        }
        // docketship#432: the fold is computed again from the body `editBody` reads, so an edit made since the read above survives.
        if (!(await foldStoryBody(gh, repo, number, merged.get(number) ?? null))) {
          gone += 1
          break
        }
        compacted += 1
        await options.sleep(WRITE_GAP_MS)
        break
      } catch (error) {
        if (!RATE_LIMITED.test(message(error))) {
          options.err(`${repo}#${number} was not compacted: ${message(error)}`)
          break
        }
        if (options.waitOnRateLimit !== true || waits >= RATE_WAIT_LIMIT) {
          options.err(`GitHub rate limit at ${repo}#${number}; run the command again after it resets: ${message(error)}`)
          stopped = true
          break
        }
        const waitMs = Math.min(RATE_WAIT_FIRST_MS * 2 ** waits, RATE_WAIT_MAX_MS)
        waits += 1
        options.err(`GitHub rate limit at ${repo}#${number}; waiting ${waitMs / 1000} s (${waits} of ${RATE_WAIT_LIMIT}): ${message(error)}`)
        await options.sleep(waitMs)
      }
    }
    if (stopped) break
  }
  const remain = found.change.length - compacted - gone
  if (found.held > 0) options.out(`${found.held} held because a review item would change`)
  options.out(`compacted ${compacted} closed stories; ${remain} remain`)
  return remain === 0 && rekey.failed.size === 0 ? 0 : 1
}
