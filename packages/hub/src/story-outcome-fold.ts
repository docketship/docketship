// docketship#4079 (reqts/lessons.md § Closed-story compaction): when a story closes, the hub replaces the `## Guesses` and `## Parked` of its body with one `## Outcome` line, in one PATCH.
// The events are the hub's own story close and a webhook `issues closed` delivery. Two events for one story run one after the other, and the second reads a body with nothing left to fold.
// The story is read live, because it may have reopened since the event. On a hub that runs a curator, the fold waits while a thread bound to the story has a `pending` run, or has not settled and so has
// no run yet; the run turning `final` is the next event. A hub that runs no curator folds at the close, since no record would ever be written. This module owns no timer.
import { compactBody } from '../../../src/core/story-outcome.ts'
import { editBody } from '../../../src/github-writes/body-edit.ts'
import { isEpic } from '../../../src/producer/issue-graph/classify.js'
import type { CuratorRunStore } from '../../../src/ports/lesson-store.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { mergedPrClosing, type ClosedStory } from './closed-with-open-pr.ts'
import { rekeyBeforeFold } from './review-item-rekey.ts'

export interface OutcomeFoldOptions {
  /** The hub's `gh`. */
  gh: Pick<GitHubPort, 'run'>
  /** True while the store names this hub the github class's owner. Absent: the caller vouches for it. */
  holds?: () => Promise<boolean>
  /** The curator's run records. Absent: the hub runs no curator, and the fold never waits. */
  curator?: Pick<CuratorRunStore, 'get' | 'pending'>
  /** The story a thread is bound to, or undefined for a thread of no story. */
  storyOf?: (threadId: string) => ClosedStory | undefined
  /** The threads bound to a story. `live` is true for one that has not settled and is not archived or deleted. */
  bound?: (story: ClosedStory) => Promise<ReadonlyArray<{ threadId: string; live: boolean }>>
  warn?: (message: string) => void
}

export interface OutcomeFold {
  /** A story closed. Resolves when the fold ran, or was left for a later event. A failure is logged and never thrown. */
  onStoryClosed(story: ClosedStory): Promise<void>
  /** A thread's curator run turned `final`: its story's fold may have waited for it. */
  onCuratorFinal(threadId: string): Promise<void>
  /** Resolves when every fold started so far has ended. A test awaits it. */
  idle(): Promise<void>
}

/** One issue as the fold reads it. */
interface StoryIssue {
  closed: boolean
  /** False for an epic and for a pull request, which hold no story's decision log. */
  story: boolean
  body: string
}

interface RestIssue {
  state?: unknown
  body?: unknown
  labels?: Array<{ name?: unknown }>
  pull_request?: unknown
}

export const storyIssueOf = (issue: RestIssue): StoryIssue => ({
  closed: issue.state === 'closed',
  // The list read names `pull_request` on a PR alone; a reply that carries it as null is an issue.
  story: (issue.pull_request === undefined || issue.pull_request === null) && !isEpic((issue.labels ?? []).map((label) => String(label.name))),
  body: typeof issue.body === 'string' ? issue.body : '',
})

export async function readStoryIssue(gh: Pick<GitHubPort, 'run'>, repo: string, number: number): Promise<StoryIssue> {
  return storyIssueOf(JSON.parse((await gh.run(['api', `repos/${repo}/issues/${number}`], { repo })).stdout) as RestIssue)
}

/**
 * docketship#432: folds the story's log sections into its `## Outcome` line through `editBody`. The fold is computed from the body `editBody` read last, so a correction made since the caller's read
 * survives, and a story that is no longer closed or no longer folds is left as it is. Returns whether it wrote.
 */
export async function foldStoryBody(gh: Pick<GitHubPort, 'run'>, repo: string, number: number, pr: number | null): Promise<boolean> {
  const change = {
    kind: 'rewrite' as const,
    apply: (body: string, info: { state: string | null }): string | null => {
      if (info.state !== 'closed') return null
      const result = compactBody(body, { pr })
      return result.kind === 'folded' ? result.body : null
    },
  }
  return (await editBody(gh, { repo, number, change, opts: { repo } })).wrote
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function createOutcomeFold(options: OutcomeFoldOptions): OutcomeFold {
  const warn = options.warn ?? (() => undefined)
  /** The last fold asked for, by story: the next one for that story runs after it. */
  const running = new Map<string, Promise<void>>()
  const keyOf = (story: ClosedStory): string => `${story.repo.toLowerCase()}#${story.number}`

  async function waitsForCurator(story: ClosedStory): Promise<boolean> {
    const runs = options.curator
    if (runs === undefined) return false
    // A pending run holds the fold even when no machine lists its thread any more.
    const pendingHere = runs.pending().some((threadId) => {
      const held = options.storyOf?.(threadId)
      return held !== undefined && keyOf(held) === keyOf(story)
    })
    if (pendingHere) return true
    return ((await options.bound?.(story)) ?? []).some((thread) => {
      const run = runs.get(thread.threadId)
      return run === undefined ? thread.live : run.state === 'pending'
    })
  }

  const foldable = (issue: StoryIssue): boolean => issue.closed && issue.story && compactBody(issue.body, { pr: null }).kind === 'folded'

  async function fold(story: ClosedStory): Promise<void> {
    const { repo, number } = story
    if (options.holds !== undefined && !(await options.holds())) return
    if (await waitsForCurator(story)) return
    const first = await readStoryIssue(options.gh, repo, number)
    if (!foldable(first)) return
    // docketship#4451: the PATCH changes the text an old accept key hashes, so the new-key accept comment goes first.
    await rekeyBeforeFold(options.gh, repo, number, first.body)
    const pr = await mergedPrClosing(options.gh, repo, number)
    // The PR reads take time, and the write replaces the whole body: `editBody` reads the body again, computes the fold from that read, and rereads it right before the write (docketship#432).
    await foldStoryBody(options.gh, repo, number, pr)
  }

  function start(story: ClosedStory): Promise<void> {
    const key = keyOf(story)
    const next: Promise<void> = (running.get(key) ?? Promise.resolve())
      .then(() => fold(story))
      .catch((error: unknown) => warn(`hub outcome fold: ${story.repo}#${story.number} failed: ${message(error)}`))
      .finally(() => {
        if (running.get(key) === next) running.delete(key)
      })
    running.set(key, next)
    return next
  }

  return {
    onStoryClosed: start,
    onCuratorFinal(threadId) {
      const story = options.storyOf?.(threadId)
      return story === undefined ? Promise.resolve() : start(story)
    },
    async idle() {
      while (running.size > 0) await Promise.all([...running.values()])
    },
  }
}
