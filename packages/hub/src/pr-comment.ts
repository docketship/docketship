// A new comment on an open PR reaches the PR's thread. The event is a webhook `issue_comment created` delivery on a PR (`onPrComment` of the hub's github), which already leaves out bots,
// docketship's own marked comments and closed PRs. The newest thread bound to the PR gets the comment as a message; a PR with no thread gets a Thread on this that carries it.
// A thread posts PR comments of its own under the owner's login, so a comment posted while a run is live, or before the thread's last activity, is the thread's own and is not sent back to it.
import { isDoneCheckComment } from '../../../src/core/done-when-line.ts'
import { isLiveRun, prKeyOf, type ThreadFacts } from '../../../src/core/model.ts'

export interface PrComment {
  repo: string
  number: number
  commentId: number
  login: string
  body: string
  createdAt: string
  url: string
}

export interface PrCommentHookOptions {
  /** True while the store names this hub the launch class's owner. */
  holds: () => Promise<boolean>
  /** The live (not archived, not deleted) threads bound to the PR row `key`. */
  threadsOf: (key: string) => Promise<readonly ThreadFacts[]>
  /** Sends `text` to thread `threadId` of the PR row `key` as a message (the row's Reply). */
  reply: (key: string, threadId: string, text: string) => Promise<unknown>
  /** Starts a Thread on this on the PR row `key` with `text` as the owner's instruction. */
  launch: (key: string, text: string) => Promise<unknown>
  now: () => number
  log?: (line: string) => void
}

export interface PrCommentHook {
  /** Sends the comment on, once per comment id. A failure is logged and never thrown. */
  onComment(comment: PrComment): Promise<void>
}

/** A delivery older than this is a replay (a reconnecting relay re-sends), not a comment to act on now. */
const FRESH_MS = 15 * 60_000
/** The longest comment body the message quotes. */
const BODY_CHARS = 4_000

const ms = (iso: string): number => {
  const t = Date.parse(iso)
  return Number.isNaN(t) ? 0 : t
}

/** The message the thread gets: who wrote what, where, and what to do with it. */
function commentMessage(comment: PrComment): string {
  const body = comment.body.length > BODY_CHARS ? `${comment.body.slice(0, BODY_CHARS)}…` : comment.body
  const quoted = body.split('\n').map((line) => `> ${line}`).join('\n')
  return [
    `@${comment.login} commented on PR #${comment.number} (${comment.url}):`,
    '',
    quoted,
    '',
    `Read it beside the PR's other comments and reviews (\`gh pr view ${comment.number} --repo ${comment.repo} --comments\`), then act on it: change the code and push to the PR's branch, answer on the PR, or both.`,
  ].join('\n')
}

export function createPrCommentHook(options: PrCommentHookOptions): PrCommentHook {
  const log = options.log ?? (() => undefined)
  const seen = new Set<number>()
  return {
    async onComment(comment) {
      const key = prKeyOf(comment.repo, comment.number)
      try {
        if (seen.has(comment.commentId)) return
        seen.add(comment.commentId)
        if (options.now() - ms(comment.createdAt) > FRESH_MS) return log(`hub pr-comment: ${key} comment ${comment.commentId} is older than 15 min; not sent`)
        if (isDoneCheckComment(comment.body)) return log(`hub pr-comment: ${key} comment ${comment.commentId} is the hub's own done-check comment; not sent`)
        if (!(await options.holds())) return
        const thread = [...(await options.threadsOf(key))].sort((a, b) => ms(b.updatedAt) - ms(a.updatedAt))[0]
        if (thread === undefined) {
          await options.launch(key, commentMessage(comment))
          return log(`hub pr-comment: ${key} comment ${comment.commentId} started a Thread on this`)
        }
        if (thread.runs.some((run) => isLiveRun(run.status))) return log(`hub pr-comment: ${key} comment ${comment.commentId} arrived while ${thread.threadId} runs; not sent`)
        if (ms(comment.createdAt) <= ms(thread.updatedAt)) return log(`hub pr-comment: ${key} comment ${comment.commentId} predates ${thread.threadId}'s last activity; not sent`)
        await options.reply(key, thread.threadId, commentMessage(comment))
        log(`hub pr-comment: ${key} comment ${comment.commentId} sent to ${thread.threadId}`)
      } catch (error) {
        log(`hub pr-comment: ${key} comment ${comment.commentId} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
  }
}
