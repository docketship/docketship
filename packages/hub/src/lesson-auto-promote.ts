// docketship#4855 (reqts/lessons.md § A lesson past the threshold promotes with no press): the lessons the hub promotes itself. Where a repo's story policy resolves `merge: true` and the repo has
// autostart, each lesson that passes its threshold gets one promote thread, which opens the rule PR. The launch runner picks and launches them (`automation-launch.ts`); this module reads and writes
// the lesson store, plans each thread's rule path and branch, and records the PR a thread opened. No timer: the thread's deadline is the lesson's own, which the rows read.
import { autoPromoteDue, lowestPromoteHelped, PROMOTE_THREAD_MS, PROMOTING_STALE_MS, type LessonPolicy } from '../../../src/core/lesson.ts'
import type { PolicySnapshot, PrSnapshot } from '../../../src/core/model.ts'
import { ruleText } from '../../../src/core/rule-file.ts'
import type { LessonStore } from '../../../src/ports/lesson-store.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { closeRulePr, planRulePr } from './lesson-promotion.ts'

/** A lesson whose plan or launch failed is not tried again for this long, so a short outage costs it one try. A hub restart forgets the wait. */
const PROMOTE_RETRY_MS = 10 * 60_000

/** A lesson's promote thread is launched at most this many times when each launch fails; then the lesson shows its Promote card. */
const PROMOTE_LAUNCH_TRIES = 3

/** What a promote thread's launch and brief carry. */
export interface PromoteThreadPlan {
  id: string
  repo: string
  title: string
  /** The rule file's whole text. */
  rule: string
  rulePath: string
  branch: string
  base: string
  stories: number
  helped: number
  harmed: number
}

export interface LessonAutoPromote {
  /** The lessons owed their one automatic Promote, in id order, whatever their repo's policy. One whose last try failed is left out for ten minutes. */
  due(): Array<{ id: string; repo: string }>
  /** The repo of a lesson, or `''` when the store holds none with `id`. */
  repoOf(id: string): string
  plan(id: string): Promise<PromoteThreadPlan>
  launched(plan: PromoteThreadPlan, threadId: string): void
  /** Notes a failed try of lesson `id`. With a `plan`, the launch itself failed and counts as one try; true when it was the last one. */
  failed(id: string, plan?: PromoteThreadPlan): boolean
  /**
   * Records each open PR that comes from a waiting promote thread's branch as that lesson's rule PR. A lesson closed meanwhile has its PR closed, as Promote does. A lesson whose thread opened no PR by
   * its deadline is stored `active` again, so briefs carry it.
   */
  bind(prs: readonly PrSnapshot[]): Promise<void>
}

export interface LessonAutoPromoteOptions {
  lessons: LessonStore
  gh: Pick<GitHubPort, 'run'>
  now: () => number
  policies: () => Pick<PolicySnapshot, 'repos'>
  /** The policy of a lesson's repo, the one its row is derived from. */
  policy: (repo: string) => LessonPolicy
  log?: ((line: string) => void) | undefined
}

export function createLessonAutoPromote(options: LessonAutoPromoteOptions): LessonAutoPromote {
  const { lessons, gh, now } = options
  const held = () => lessons.cardFacts(lowestPromoteHelped({ repos: options.policies().repos }))
  /** Per lesson whose last try failed, the instant it may be tried again. */
  const retryAt = new Map<string, number>()
  return {
    due: () => held()
      .filter((facts) => (retryAt.get(facts.lesson.id) ?? 0) <= now() && autoPromoteDue(facts, options.policy(facts.lesson.repo), now()))
      .map(({ lesson }) => ({ id: lesson.id, repo: lesson.repo })),
    repoOf: (id) => lessons.get(id)?.repo ?? '',
    async plan(id) {
      const facts = lessons.facts(id)
      if (facts === undefined) throw new Error(`no lesson ${id}`)
      const { lesson, distinctStories } = facts
      const { base, rulePath, branch } = await planRulePr(gh, lesson, (path) => lessons.rulePathHeld(lesson.repo, path, id))
      return { id, repo: lesson.repo, title: lesson.title, rule: ruleText(lesson), rulePath, branch, base, stories: distinctStories, helped: lesson.helped, harmed: lesson.harmed }
    },
    launched(plan, threadId) {
      const since = now()
      if (lessons.promoteThread(plan.id, { threadId, rulePath: plan.rulePath, branch: plan.branch, since, deadline: since + PROMOTE_THREAD_MS }) === undefined) {
        options.log?.(`lesson ${plan.id}: its promote thread ${threadId} launched, but the lesson is no longer active`)
      }
    },
    failed(id, plan) {
      retryAt.set(id, now() + PROMOTE_RETRY_MS)
      return plan !== undefined && lessons.promoteThreadFailed(id, { rulePath: plan.rulePath, branch: plan.branch, now: now(), limit: PROMOTE_LAUNCH_TRIES })
    },
    async bind(prs) {
      for (const { lesson, launch } of lessons.promoteThreadsAwaitingPr()) {
        const pr = prs.find((p) => p.headRef === launch.branch && p.repo.toLowerCase() === lesson.repo.toLowerCase())
        if (pr === undefined) {
          if (lesson.state === 'promoting' && now() >= launch.deadline) lessons.setState(lesson.id, 'active')
          continue
        }
        const ref = { repo: lesson.repo, number: pr.number, url: pr.url }
        if (lessons.promoting(lesson.id, { pr: ref, rulePath: launch.rulePath, since: launch.since, deadlineAt: launch.since + PROMOTING_STALE_MS }) !== undefined) continue
        await closeRulePr(gh, ref).catch((error: unknown) => options.log?.(`lesson ${lesson.id}: #${pr.number} not closed: ${error instanceof Error ? error.message : String(error)}`))
      }
    },
  }
}
