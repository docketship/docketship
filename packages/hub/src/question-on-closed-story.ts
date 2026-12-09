// docketship#2685 (reqts/self-healing.md): invariant `question-on-closed-story`. A story thread asked the owner a question; the story then closed (its PR merged, or it closed as a duplicate), and the row stayed
// needs-you for a question nobody needs answered (#2454, #2436). T3 queues a message behind an open question and never starts it, so a reply cannot clear it: the hub dismisses the question first
// (`dismiss-question`, T3's `thread.user-input.dismiss`), then sends one message that names the close, then settles the thread. The event is a story close (the hub's own close or a webhook `issues closed`).
// The story is read live first, because it may have reopened since. The dismiss runs outside the heal cap so a failed dismiss retries on the next close event; the message and the settle run under `runHeal`
// (once per thread per 24 h, `key` the thread; docketship#4466: one story can hold several threads that ask). The hub never answers the question: the dismissal carries no answer. This module owns no timer.
// docketship#2714: a second trigger, the thread side. A thread change that adds a question (`onThread`), and a machine's snapshot or reconnect (`onMachineThreads`), read the story of a thread that holds a
// question and run the same repair when it is closed, so a question asked after the close, or open before this heal shipped, does not wait for a story-close event. Neither walks the threads on a clock.
// docketship#4403: invariant `question-on-closed-pr`, the same repair for a PR thread once its PR is merged or closed. Its close event is a webhook `pull_request closed` delivery (`onPrClosed`), and the two
// thread-side triggers above read its PR. One PR holds several threads (a Fix per red head, a Review), each capped as a story's threads are, and it files no story: a PR that merges under a question is routine.
import { HEAL_INVARIANTS } from '../../../src/core/heal.ts'
import { prKeyOf, storyKeyOf } from '../../../src/core/model.ts'
import type { AgentLinkThread } from '@docketship/contracts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import type { ThreadVerb } from './agent-link.ts'
import type { ClosedStory } from './closed-with-open-pr.ts'
import type { HubHeal } from './heal.ts'

export interface QuestionOnClosedStoryOptions {
  heal: Pick<HubHeal, 'run'>
  /** The hub's `gh`, to read the story's state and close reason. */
  gh: Pick<GitHubPort, 'run'>
  /** The hub's thread commands (the agent link). */
  threads: { command(threadId: string, verb: ThreadVerb, text?: string): Promise<unknown> }
  /** The threads bound to the story that hold an open question. */
  asking(story: ClosedStory): Promise<ReadonlyArray<{ threadId: string }>>
  /** The story a thread is bound to (its subject), or undefined for a thread of no story. Read only for a thread that holds a question. */
  storyOf(threadId: string): ClosedStory | undefined
  /** docketship#4403: the PR threads of the PR that hold an open question. A story thread that only links the PR is not one. */
  askingPr(pr: PrNumber): Promise<ReadonlyArray<{ threadId: string }>>
  /** docketship#4403: the PR a PR thread is launched on (its subject), or undefined for any other thread. Read only for a thread that holds a question. */
  prOf(threadId: string): PrNumber | undefined
  /** True while the store names this hub the owner of the settle class. Absent: the caller vouches for it. */
  holds?: () => Promise<boolean>
  /** Whether the agent holding the thread serves `dismiss-question`; an agent that predates it would refuse the command. Absent: sent. */
  serves?: (threadId: string, kind: 'dismiss-question') => Promise<boolean>
  warn?: (message: string) => void
}

export interface QuestionOnClosedStory {
  /** Runs the check for a story that just closed. A failure is logged and never thrown. */
  onStoryClosed(story: ClosedStory): Promise<void>
  /** docketship#4403: runs the check for a PR that just merged or closed. A failure is logged and never thrown. */
  onPrClosed(pr: PrNumber): Promise<void>
  /**
   * docketship#2714: the agent link's `onThreadChange`. When `next` adds a question the held copy lacks, to a live thread of a story, the hub reads the story and repairs the thread if it is closed.
   * The repair runs in the background: the link handles an agent's messages one at a time, and the repair waits on that agent's replies. Never throws.
   */
  onThread(held: AgentLinkThread | undefined, next: AgentLinkThread): Promise<void>
  /** docketship#2714: the threads a machine's snapshot carried, or the hub held across its restart. Each live thread that holds a question is read as `onThread` reads one the hub had not held, one after the other, in the background. Never throws. */
  onMachineThreads(threads: readonly AgentLinkThread[]): Promise<void>
  /** Resolves when every repair started so far has ended. A test awaits it. */
  idle(): Promise<void>
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const REASONS: Readonly<Record<string, string>> = { COMPLETED: 'completed', NOT_PLANNED: 'not planned' }

/** One PR, by its repo and number. */
interface PrNumber {
  repo: string
  number: number
}

/** What a thread's question is about: its story, or the PR a PR thread is launched on. */
interface Subject extends PrNumber {
  kind: 'story' | 'pr'
}

const INVARIANTS: Readonly<Record<Subject['kind'], string>> = { story: 'question-on-closed-story', pr: 'question-on-closed-pr' }

/** The message the thread receives: it names the story or PR and how it closed, and says no answer or work is wanted. */
function closeMessage(subject: Subject, how: string, closedAt: string | null): string {
  return `${subject.repo}#${subject.number} ${how}${closedAt === null ? '' : ` at ${closedAt}`}. The question this thread asked no longer applies, so the hub dismissed it. Do no further work and send no reply; the hub settles this thread now.`
}

export function createQuestionOnClosedStory(options: QuestionOnClosedStoryOptions): QuestionOnClosedStory {
  const warn = options.warn ?? (() => undefined)

  /** Reads the story or PR live; when it is closed, how it closed and when. One that is open (a story may have reopened since) returns null. */
  async function readClosed(subject: Subject): Promise<{ how: string; closedAt: string | null } | null> {
    const fields = subject.kind === 'story' ? 'state,stateReason,closedAt' : 'state,closedAt'
    const live = JSON.parse((await options.gh.run([subject.kind === 'story' ? 'issue' : 'pr', 'view', String(subject.number), '--repo', subject.repo, '--json', fields], { repo: subject.repo })).stdout) as { state?: unknown; stateReason?: unknown; closedAt?: unknown }
    const closedAt = typeof live.closedAt === 'string' ? live.closedAt : null
    if (subject.kind === 'pr') {
      if (live.state === 'MERGED') return { how: 'merged', closedAt }
      return live.state === 'CLOSED' ? { how: 'closed without a merge', closedAt } : null
    }
    if (live.state !== 'CLOSED') return null
    return { how: `closed as ${(typeof live.stateReason === 'string' ? REASONS[live.stateReason] : undefined) ?? 'closed'}`, closedAt }
  }

  /** Dismisses one thread's question, then tells the thread and settles it under the heal cap. True when the dismiss went through. */
  async function repair(subject: Subject, threadId: string, closed: { how: string; closedAt: string | null }): Promise<boolean> {
    if (options.serves !== undefined && !(await options.serves(threadId, 'dismiss-question'))) return false
    try {
      await options.threads.command(threadId, 'dismiss-question')
    } catch (error) {
      warn(`hub heal: ${INVARIANTS[subject.kind]}: dismiss-question failed for ${threadId} of ${subject.repo}#${subject.number}: ${errorText(error)}`)
      return false
    }
    const invariant = INVARIANTS[subject.kind]
    await options.heal.run(
      { subject: (subject.kind === 'story' ? storyKeyOf : prKeyOf)(subject.repo, subject.number), invariant, cause: threadId, reversal: HEAL_INVARIANTS[invariant]?.reversal ?? '', perCause: true, ...(subject.kind === 'pr' ? { story: false } : {}) },
      async () => {
        await options.threads.command(threadId, 'message', closeMessage(subject, closed.how, closed.closedAt))
        await options.threads.command(threadId, 'settle')
      },
    )
    return true
  }

  const live = (t: AgentLinkThread): boolean => t.openUserInput !== null && t.openUserInput !== undefined && t.settledAt === null && t.archivedAt === null && t.deletedAt === null

  /** The story a thread is bound to, else the PR it is launched on. */
  const subjectOf = (threadId: string): Subject | undefined => {
    const story = options.storyOf(threadId)
    if (story !== undefined) return { kind: 'story', repo: story.repo, number: story.number }
    const pr = options.prOf(threadId)
    return pr === undefined ? undefined : { kind: 'pr', repo: pr.repo, number: pr.number }
  }

  /** Runs the repair for each thread that asks about a subject a close event named. */
  async function onClosed(subject: Subject, asking: () => Promise<ReadonlyArray<{ threadId: string }>>): Promise<void> {
    try {
      if (options.holds !== undefined && !(await options.holds())) return
      const threads = await asking()
      if (threads.length === 0) return
      const closed = await readClosed(subject)
      if (closed === null) return
      for (const { threadId } of threads) await repair(subject, threadId, closed)
    } catch (error) {
      warn(`hub heal: ${INVARIANTS[subject.kind]} for ${subject.repo}#${subject.number} failed: ${errorText(error)}`)
    }
  }

  /** Reads the story or PR of one thread that holds a new question and repairs the thread when it is closed. */
  async function check(next: AgentLinkThread): Promise<void> {
    try {
      const subject = subjectOf(next.threadId)
      if (subject === undefined) return
      if (options.holds !== undefined && !(await options.holds())) return
      const closed = await readClosed(subject)
      if (closed !== null) await repair(subject, next.threadId, closed)
    } catch (error) {
      warn(`hub heal: question on a closed story or PR for thread ${next.threadId} failed: ${errorText(error)}`)
    }
  }

  const running = new Set<Promise<void>>()
  const background = (run: () => Promise<void>): void => {
    const tracked = run().finally(() => running.delete(tracked))
    running.add(tracked)
  }

  return {
    async onThread(held, next) {
      if (!live(next)) return
      if (held?.openUserInput?.askedAt === next.openUserInput?.askedAt && held?.openUserInput?.text === next.openUserInput?.text) return
      background(() => check(next))
    },
    async onMachineThreads(threads) {
      const asking = threads.filter(live)
      if (asking.length === 0) return
      background(async () => {
        for (const thread of asking) await check(thread)
      })
    },
    async idle() {
      while (running.size > 0) await Promise.all([...running])
    },
    onStoryClosed: (story) => onClosed({ kind: 'story', repo: story.repo, number: story.number }, () => options.asking(story)),
    onPrClosed: (pr) => onClosed({ kind: 'pr', repo: pr.repo, number: pr.number }, () => options.askingPr(pr)),
  }
}
