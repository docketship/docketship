// reqts/approvals-reviewer-reply.md (docketship#306): a reply from a reviewer named in an `approvals:` gate removes that reviewer's waiting label, adds `needs-review`,
// and wakes the story's thread. A reply from the login the story's ended thread waits on (`WAITING ON PERSON @<login>`) wakes that thread too, with no label write.
// The reply is a webhook delivery (`onReviewerReply` of the hub's github), which already leaves out bots, docketship's own comments and closed PRs.
import { isLiveRun, prKeyOf, storyKeyOf, type ThreadFacts } from '../../../src/core/model.ts'
import type { ApprovalGate } from '../../../src/core/approvals.ts'
import { namesReviewer, reviewerReplyPlan, type ReviewerReplyPlan } from '../../../src/core/reviewer-reply.ts'

export interface ReviewerReply {
  repo: string
  kind: 'pr-review' | 'pr-comment' | 'issue-comment'
  /** The PR (`pr-review`, `pr-comment`) or the issue (`issue-comment`) the reply was written on. */
  number: number
  /** `review:<id>` or `comment:<id>`: GitHub numbers reviews and comments separately. */
  replyId: string
  login: string
  createdAt: string
  url: string
}

/** An open PR a reply concerns, as the hub reads it now. `closes` holds the issue numbers its body closes. */
interface ReplyPr {
  number: number
  labels: readonly string[]
  closes: readonly number[]
}

export interface ReviewerReplyHookOptions {
  /** True while the store names this hub the launch class's owner. */
  holds: () => Promise<boolean>
  /** The repo's resolved approval gates. */
  gatesOf: (repo: string) => readonly ApprovalGate[]
  /** The open PRs the reply concerns: the PR it was written on, or each open PR that closes the issue it was written on. */
  prsFor: (reply: ReviewerReply) => Promise<readonly ReplyPr[]>
  /** One label write on the PR: adds `plan.add`, then removes `plan.remove`. */
  writeLabels: (repo: string, number: number, plan: ReviewerReplyPlan) => Promise<void>
  /** The live (not archived, not deleted) threads bound to the story row `key`. */
  threadsOf: (key: string) => Promise<readonly ThreadFacts[]>
  /** The login the ended `thread` of story `story` in `repo` waits on (a person wait); null for a live run or any other ending. */
  personWaitOf: (repo: string, story: number, thread: ThreadFacts) => Promise<string | null>
  /** Sends `text` to the story row's thread as a message (the row's Reply). */
  reply: (key: string, text: string) => Promise<unknown>
  /** Starts an Answer launch on the story row `key` with `text` as the owner's instruction. */
  launch: (key: string, text: string) => Promise<unknown>
  now: () => number
  log?: (line: string) => void
}

export interface ReviewerReplyHook {
  /** Writes the labels and wakes the story, once per reply id. A failure is logged and never thrown. */
  onReply(reply: ReviewerReply): Promise<void>
}

/** A delivery older than this is a replay (a reconnecting relay re-sends), not a reply to act on now. */
const FRESH_MS = 15 * 60_000

const ms = (iso: string): number => {
  const t = Date.parse(iso)
  return Number.isNaN(t) ? 0 : t
}

const whereOf = (reply: ReviewerReply): string => (reply.kind === 'issue-comment' ? `issue #${reply.number}` : `PR #${reply.number}`)

/** The message a thread that waited on the replier gets when no label moved. */
function personWakeMessage(reply: ReviewerReply): string {
  return [
    `@${reply.login} replied on ${whereOf(reply)} (${reply.url}). This thread ended waiting on @${reply.login}.`,
    '',
    'Read the reply, then act on it: change the code and push, answer where the reply was written, or both.',
  ].join('\n')
}

/** The message the story's thread gets: who replied, where, and what to do with it. */
function wakeMessage(reply: ReviewerReply, plan: ReviewerReplyPlan): string {
  const where = whereOf(reply)
  return [
    `@${reply.login} replied on ${where} (${reply.url}).`,
    '',
    `The hub removed ${plan.remove.join(', ')} from the PR and added ${plan.add.join(', ')}, so the merge stays held for the owner.`,
    `Read the reply, then act on it: change the code and push, answer on the PR, or both. If the reply leaves a question open, add ${plan.remove.join(', ')} to the PR again.`,
  ].join('\n')
}

export function createReviewerReplyHook(options: ReviewerReplyHookOptions): ReviewerReplyHook {
  const log = options.log ?? (() => undefined)
  const seen = new Set<string>()
  return {
    async onReply(reply) {
      const tag = `${reply.repo}#${reply.number} ${reply.replyId}`
      try {
        const gates = options.gatesOf(reply.repo)
        const reviewer = namesReviewer(gates, reply.login)
        if (seen.has(`${reply.repo}\n${reply.replyId}`)) return
        seen.add(`${reply.repo}\n${reply.replyId}`)
        if (options.now() - ms(reply.createdAt) > FRESH_MS) return log(`hub reviewer-reply: ${tag} is older than 15 min; not acted on`)
        if (!(await options.holds())) return
        const prs = await options.prsFor(reply)
        // The story the reply concerns: the issue it was written on, or the single issue the PR it was written on closes.
        const storyOf = (pr: { closes: readonly number[] }): number | null => (reply.kind === 'issue-comment' ? reply.number : pr.closes.length === 1 ? (pr.closes[0] ?? null) : null)
        const stories = new Set<number>()
        let woken: ReviewerReplyPlan | null = null
        for (const pr of reviewer ? prs : []) {
          const plan = reviewerReplyPlan(gates, reply.login, pr.labels)
          if (plan === null) continue
          await options.writeLabels(reply.repo, pr.number, plan)
          log(`hub reviewer-reply: ${tag} moved PR #${pr.number}: ${plan.remove.join(', ')} off, ${plan.add.join(', ')} on`)
          woken = plan
          const story = storyOf(pr)
          if (story !== null) stories.add(story)
        }
        if (woken !== null) {
          for (const story of stories) await wake(reply, story, wakeMessage(reply, woken), true)
          if (stories.size === 0) log(`hub reviewer-reply: ${tag} names no single story to wake (PR ${prKeyOf(reply.repo, reply.number)})`)
        }
        // A reply from the login a story's ended thread waits on wakes that thread; a story the label move already woke gets no second message.
        const waitedOn = new Set<number>(reply.kind === 'issue-comment' ? [reply.number] : [])
        for (const pr of reply.kind === 'issue-comment' ? [] : prs) {
          const story = storyOf(pr)
          if (story !== null) waitedOn.add(story)
        }
        for (const story of waitedOn) if (!stories.has(story)) await wakePerson(reply, story)
      } catch (error) {
        log(`hub reviewer-reply: ${tag} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
  }

  async function newestThread(key: string): Promise<ThreadFacts | undefined> {
    return [...(await options.threadsOf(key))].sort((a, b) => ms(b.updatedAt) - ms(a.updatedAt))[0]
  }

  async function wakePerson(reply: ReviewerReply, story: number): Promise<void> {
    const key = storyKeyOf(reply.repo, story)
    const thread = await newestThread(key)
    if (thread === undefined) return
    const login = await options.personWaitOf(reply.repo, story, thread)
    if (login === null || login.toLowerCase() !== reply.login.toLowerCase()) return
    await wake(reply, story, personWakeMessage(reply), false, thread)
  }

  async function wake(reply: ReviewerReply, story: number, text: string, launchWhenNone: boolean, known?: ThreadFacts): Promise<void> {
    const key = storyKeyOf(reply.repo, story)
    const thread = known ?? (await newestThread(key))
    if (thread === undefined) {
      if (!launchWhenNone) return
      await options.launch(key, text)
      return log(`hub reviewer-reply: ${reply.replyId} started an Answer launch on ${key}`)
    }
    if (thread.runs.some((run) => isLiveRun(run.status))) return log(`hub reviewer-reply: ${reply.replyId} arrived while ${thread.threadId} runs; not sent`)
    if (ms(reply.createdAt) <= ms(thread.updatedAt)) return log(`hub reviewer-reply: ${reply.replyId} predates ${thread.threadId}'s last activity; not sent`)
    await options.reply(key, text)
    log(`hub reviewer-reply: ${reply.replyId} sent to ${thread.threadId} on ${key}`)
  }
}

/** True for a `gh` failure that says the label is not on the PR (a removal that raced another writer). */
const labelAlreadyGone = (error: unknown): boolean => /404|not found|does not exist/i.test(error instanceof Error ? `${error.message}\n${String((error as { stderr?: unknown }).stderr ?? '')}` : String(error))

/**
 * The hub's label write for a reply: adds the labels first, then removes each one, so the PR never holds neither `needs-review` nor the waiting label.
 * `gh` is the App-token writer, which reads the credential from `opts.repo`. A removal of a label already gone is not an error.
 */
export function reviewerLabelWriter(gh: { run: (args: string[], opts?: { repo?: string }) => Promise<unknown> }): ReviewerReplyHookOptions['writeLabels'] {
  return async (repo, number, plan) => {
    if (plan.add.length > 0) await gh.run(['api', `repos/${repo}/issues/${number}/labels`, '-X', 'POST', ...plan.add.flatMap((label) => ['-f', `labels[]=${label}`])], { repo })
    for (const label of plan.remove) {
      try {
        await gh.run(['api', `repos/${repo}/issues/${number}/labels/${encodeURIComponent(label)}`, '-X', 'DELETE'], { repo })
      } catch (error) {
        if (!labelAlreadyGone(error)) throw error
      }
    }
  }
}
