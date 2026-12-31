// docketship#2700 (reqts/answer-pass.md): a story thread's open question (docketship#4317: or a PR thread's) goes to one answer pass before it reaches the owner's needs-you section.
// The hub starts the pass from the agent link's thread change feed, and (docketship#2730) from the threads a snapshot carries or the hub held across a restart. While the pass runs, the link lists the thread with no open question (`answering`), so the row reads as the running thread it is.
// A pass that answers writes the answer and the alternative it rejected under the story's `## Guesses`, then sends the answer to the thread (the link turns a message to a thread with an open question into `answer`).
// Every other outcome (an owner-only question, a decline, a model or GitHub failure, a failed write) clears the mask and leaves the question as the thread asked it.
import { answerDone, appendGuess, askSubjectOf, firstCommentAllowed, keptWithOwner, OWNER_ONLY_DEFAULT, passSubjectOf, recommendedAnswer, type AnswerContext, type AnswerDecision, type AskSubject } from '../../../src/core/answer-pass.ts'
import type { RepoPolicy } from '../../../src/core/model.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { editBody } from '../../../src/github-writes/body-edit.ts'
import { subjectOf } from '../../../src/launch/ids.ts'
import { HUB_ANSWERED_MARK, HUB_APPLIED_MARK, type AgentLinkThread } from '@docketship/contracts'
type Questions = NonNullable<AgentLinkThread['openUserInput']>['questions']
import { ownerName } from '../../../src/core/owner.ts'

export interface AnswerPassOptions {
  /** The model call: reads the facts, returns a decision. It never sends anything; the pass does. A throw hands the question to the owner. Absent: a question with no recommended option goes to the owner without a model call. */
  answerer?: ((ctx: AnswerContext) => Promise<AnswerDecision>) | undefined
  /** The hub's `gh`: it reads the issue and the PRs and writes the `## Guesses` entry. Absent: no model call. */
  gh?: Pick<GitHubPort, 'run'> | undefined
  /** docketship#3834: writes the `brief-defect` automation record for a question outside the owner-only list. The id is the same for one question, so a rescan writes the record again in place. */
  defect: (id: string, record: { threadId: string; askedAt: string; question: string; outcome: 'applied-recommendation' | 'no-recommendation' }) => Promise<void>
  /** The repo's owner-only list (`answer_pass.owner_only`), or undefined for the default list. */
  ownerOnly: (repo: string) => readonly string[] | undefined
  /** docketship#4317: the repo's policy, which says whether the pass takes its PR threads' questions. */
  policy: (repo: string) => Pick<RepoPolicy, 'risk' | 'autoMerge'> | undefined
  /** reqts/owner-only-rule-version.md: the version of a repo's owner-only rules. When it changes, the pass forgets its handled and left questions for that repo and rescans the held threads once. */
  ruleVersion: (repo: string) => string
  /** The threads the hub holds now; the rescan after a version change reads them. */
  threads: () => Promise<readonly AgentLinkThread[]>
  /** docketship#2768: the hub's held copy of the thread now, or undefined when no machine holds it. The pass reads `openUserInput` from it after the model call: an agent's replay after a resume can close the question the scan started from. */
  held: (threadId: string) => Promise<AgentLinkThread | undefined>
  /** Sends the answer to the thread (`ThreadsPort.command(threadId, 'message', text)`). */
  reply: (threadId: string, text: string) => Promise<unknown>
  /** Runs after the mask changes, so the live feed and the rows read it. */
  onChange: () => void
  log: (message: string) => void
  /** reqts/automation-liveness.md: the clock `stats().lastStartedAt` reads. Default: the system clock. */
  now?: () => Date
}

/** reqts/automation-liveness.md: what the pass has done since the hub started. */
export interface AnswerPassStats {
  enabled: true
  /** Passes that began: one per question. */
  started: number
  /** Passes that sent an answer to the thread. */
  answered: number
  /** docketship#3834: questions outside the owner-only list that a thread asked, with or without a recommended option. One `brief-defect` record each. */
  defects: number
  lastStartedAt: string | null
}

/** docketship#3834: what a backfill did. `answered` counts the open questions the pass answered from their recommended option; `remaining` counts the ones it left with the owner. */
interface AnswerBackfill {
  answered: number
  remaining: number
}

export interface AnswerPass {
  /** reqts/automation-liveness.md: the pass's counters, for the hub health. */
  stats(): AnswerPassStats
  /** The agent link's `onThreadChange`: starts a pass when `next` holds a question the pass has not seen. Never throws. */
  onThreadChange(machineId: string, held: AgentLinkThread | undefined, next: AgentLinkThread): Promise<void>
  /** docketship#2730: the threads a machine's snapshot carried, or the hub held across its restart. Each one with an open question goes through `onThreadChange` as a thread the hub had not held. Never throws. */
  scan(machineId: string, threads: readonly AgentLinkThread[]): Promise<void>
  /** The threads whose question a pass holds out of needs-you now, and a counter that moves with the set. */
  answering: { has(threadId: string): boolean; version(): number }
  /** docketship#2997: whether a pass ended on the question (`askedAt`) without answering it, so the question stays with the owner. False while the pass runs, after it answers, and for a closed story. */
  left: { has(threadId: string, askedAt: string): boolean }
  /** docketship#3834: forgets what the pass handled for every open question it takes that has no typed ask, runs each through the pass again, and waits for them. Never throws. */
  backfill(): Promise<AnswerBackfill>
  /** docketship#3834: whether the pass left the question (`askedAt`) with the owner because its thread offered no recommended option. */
  brokeBrief: { has(threadId: string, askedAt: string): boolean }
  /** Resolves when every pass started so far has ended. A test awaits it. */
  idle(): Promise<void>
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))
/** The reply the thread reads. It says where the answer came from, so a thread (and the owner, reading it later) can tell it from the owner's own reply. */
const replyText = (answer: string, kind: AskSubject['kind']): string => `${answer}\n\n${HUB_ANSWERED_MARK} from the ${kind === 'pr' ? 'PR, the PRs that name it' : 'story, its PRs'} and the repo, not by ${ownerName()}. The answer and the alternative it turned down sit under ## Guesses in ${kind === 'pr' ? "the PR's body" : "the story's issue"}. Reply here to change it.)`

/** docketship#3834: the reply for a recommended option the pass applied. It says whose answer this is, so the thread (and the owner, reading it later) can tell it from the owner's own reply. */
const tierZeroText = (answer: string): string => `${answer}\n\n${HUB_APPLIED_MARK} this question is not on the owner-only list, so the option the thread marked (Recommended) is the answer, and ${ownerName()} was not asked. Decide questions like this one yourself and record them under ## Guesses; ask ${ownerName()} only for a class on the owner-only list. Reply here to change it.)`

export function createAnswerPass(options: AnswerPassOptions): AnswerPass {
  const { log } = options
  /** The model path needs both its answerer and a `gh`; with either absent the pass answers from recommended options only. */
  const model = options.answerer !== undefined && options.gh !== undefined ? { answerer: options.answerer, gh: options.gh } : undefined
  const handled = new Set<string>()
  const masked = new Set<string>()
  const left = new Set<string>()
  const broke = new Set<string>()
  const running = new Set<Promise<void>>()
  /** The rule version each repo's questions were last read under, and the repo of each handled question. */
  const versions = new Map<string, string>()
  const repoOfKey = new Map<string, string>()
  let version = 0
  let started = 0
  let answered = 0
  let defects = 0
  let lastStartedAt: string | null = null
  const now = options.now ?? (() => new Date())
  const setMask = (threadId: string, on: boolean): void => {
    if (on === masked.has(threadId)) return
    if (on) masked.add(threadId)
    else masked.delete(threadId)
    version += 1
    options.onChange()
  }

  const readIssue = async (gh: Pick<GitHubPort, 'run'>, repo: string, story: number): Promise<{ body: string; state: string } | null> => {
    const out = await gh.run(['api', `repos/${repo}/issues/${story}`])
    const issue = JSON.parse(out.stdout) as { body?: string | null; state?: string }
    return typeof issue.state === 'string' ? { body: issue.body ?? '', state: issue.state } : null
  }
  const readPrs = async (gh: Pick<GitHubPort, 'run'>, repo: string, story: number): Promise<AnswerContext['prs']> => {
    const out = await gh.run(['pr', 'list', '--repo', repo, '--state', 'all', '--search', String(story), '--json', 'number,title,state,mergedAt,headRefName', '--limit', '20'])
    const prs = JSON.parse(out.stdout) as AnswerContext['prs']
    return Array.isArray(prs) ? prs : []
  }

  /** docketship#2768: whether the hub's held copy of the thread still shows the question this pass started on. */
  const stillAsked = async (threadId: string, askedAt: string): Promise<boolean> => (await options.held(threadId))?.openUserInput?.askedAt === askedAt

  /** `fromHeld` is true for a pass the scan started: its question came from the held copy, and the agent's replay after a resume (a `changes` batch the hub applies later) can still close it. */
  async function pass(threadId: string, subject: AskSubject, question: string, askedAt: string, fromHeld: boolean, questions: Questions): Promise<void> {
    const { repo, number: story } = subject
    const list = options.ownerOnly(repo) ?? OWNER_ONLY_DEFAULT
    const kind = keptWithOwner(question, list)
    const key = `${threadId}|${askedAt}`
    if (kind !== null) {
      left.add(key)
      return log(`answer pass: ${threadId} stays with ${ownerName()} (${kind})`)
    }
    // Only an answer or a closed story takes the question off the owner; every other end leaves it with him (docketship#2997).
    let leaves = true
    setMask(threadId, true)
    try {
      // docketship#3834 (reqts/answer-pass.md, "Tier 0"): a question outside the owner-only list was the thread's to decide. A recommended option is applied as the answer; none leaves the question with the owner as a broken brief. Both write one `brief-defect` record.
      const recommended = recommendedAnswer(questions)
      if (recommended !== null) {
        if (fromHeld && !(await stillAsked(threadId, askedAt))) return log(`answer pass: ${threadId}'s question was closed while the pass ran; nothing sent`)
        await options.defect(`brief-defect:${key}`, { threadId, askedAt, question, outcome: 'applied-recommendation' })
        defects += 1
        await options.reply(threadId, tierZeroText(recommended))
        leaves = false
        answered += 1
        return log(`answer pass: applied the recommended option for ${threadId} (${repo}#${story})`)
      }
      await options.defect(`brief-defect:${key}`, { threadId, askedAt, question, outcome: 'no-recommendation' })
      defects += 1
      broke.add(key)
      if (model === undefined) return log(`answer pass: ${threadId} asked with no recommended option; the brief is broken and the question stays with ${ownerName()}`)
      const issue = await readIssue(model.gh, repo, story)
      if (issue === null) return log(`answer pass: ${repo}#${story} has no readable issue; ${threadId} stays with ${ownerName()}`)
      // docketship#2714, #4403: a closed story's or PR's question is dismissed by `question-on-closed-story` or `question-on-closed-pr`; a reply here would reach a thread that is about to settle.
      if (issue.state.toLowerCase() === 'closed') {
        leaves = false
        return log(`answer pass: ${repo}#${story} is closed; nothing sent to ${threadId}`)
      }
      if (answerDone(issue.body, threadId, askedAt)) return log(`answer pass: ${threadId} was answered before; the question stays as the thread holds it`)
      const decision = await model.answerer({ threadId, question, askedAt, repo, story, ...(subject.kind === 'pr' ? { isPr: true } : {}), ownerOnly: list, issueBody: issue.body, issueState: issue.state, prs: await readPrs(model.gh, repo, story) })
      if (decision.kind === 'owner-only') return log(`answer pass: the model put ${threadId}'s question on ${ownerName()}'s list (${decision.category})`)
      if (decision.kind === 'decline') return log(`answer pass: declined ${threadId}: ${decision.reason}`)
      // docketship#2768: the held thread can have changed during the model call (the agent's replay after a resume, or the owner answering in T3), so the question is read again before anything is written.
      if (fromHeld && !(await stillAsked(threadId, askedAt))) return log(`answer pass: ${threadId}'s question was closed while the pass ran; nothing sent`)
      // The record first: a reply with no `## Guesses` entry would leave the owner no trace of the answer.
      // docketship#432: `editBody` reads the body itself and adds the entry to the body it wrote against, so a correction made since the model call survives. An issue that vanished throws here and the pass leaves the question with the owner.
      await editBody(model.gh, { repo, number: story, change: { kind: 'rewrite', apply: (body) => appendGuess(body, { threadId, askedAt, question, answer: decision.text, rejected: decision.rejected }) } })
      if (fromHeld && !(await stillAsked(threadId, askedAt))) return log(`answer pass: ${threadId}'s question was closed before the reply; nothing sent (the ## Guesses entry stays)`)
      // The mask stays until the reply is sent, so the row never reads needs-you in between.
      await options.reply(threadId, replyText(decision.text, subject.kind))
      leaves = false
      answered += 1
      log(`answer pass: answered ${threadId} (${repo}#${story})`)
    } catch (error) {
      log(`answer pass: ${threadId} stays with ${ownerName()}: ${errorText(error)}`)
    } finally {
      // Recorded before the mask clears, so the question is never in neither state.
      if (leaves) left.add(key)
      setMask(threadId, false)
    }
  }

  /** reqts/owner-only-rule-version.md: forgets what the pass handled for `repo` and reads the held threads again. The `## Guesses` marker still stops a second answer. */
  async function rescan(repo: string): Promise<void> {
    for (const [key, keyRepo] of repoOfKey) {
      if (keyRepo !== repo) continue
      handled.delete(key)
      left.delete(key)
      repoOfKey.delete(key)
    }
    const threads = await options.threads()
    // A thread that asks again while the rescan awaits starts through `onThreadChange`; `handled` stops the second start.
    for (const thread of threads) await start(thread, undefined, true)
    options.onChange()
  }

  async function start(next: AgentLinkThread, held: AgentLinkThread | undefined, fromHeld: boolean): Promise<void> {
    try {
      const repoNow = askSubjectOf(subjectOf(next.threadId))?.repo
      if (repoNow !== undefined) {
        // A policy that loads or changes after the hub starts moves which PR questions the pass takes, so it rereads them as a rule change does.
        const version = `${options.ruleVersion(repoNow)}:${firstCommentAllowed(options.policy(repoNow))}`
        const before = versions.get(repoNow)
        versions.set(repoNow, version)
        if (before !== undefined && before !== version) {
          log(`answer pass: the owner-only rules for ${repoNow} changed; reading its held questions again`)
          await rescan(repoNow)
        }
      }
      const asked = next.openUserInput
      if (asked === null || asked === undefined) return
      // docketship#2958: a question that came with a typed `docketship_ask` block is checked by the asks (a card for the owner, or a `Restate:` reply); it skips this pass.
      if (next.openAsk !== null && next.openAsk !== undefined) return
      if (held?.openUserInput?.askedAt === asked.askedAt && held.openUserInput.text === asked.text) return
      const handledKey = `${next.threadId}|${asked.askedAt}`
      if (handled.has(handledKey)) return
      const subject = passSubjectOf(subjectOf(next.threadId), options.policy)
      if (subject === null) return
      handled.add(handledKey)
      repoOfKey.set(handledKey, subject.repo)
      started += 1
      lastStartedAt = now().toISOString()
      // The mask is set before this handler returns, so the row's next read already hides the question.
      const kept = keptWithOwner(asked.text, options.ownerOnly(subject.repo) ?? OWNER_ONLY_DEFAULT) !== null
      if (!kept) setMask(next.threadId, true)
      const run = pass(next.threadId, subject, asked.text, asked.askedAt, fromHeld, asked.questions)
      const tracked = run.finally(() => running.delete(tracked))
      running.add(tracked)
    } catch (error) {
      log(`answer pass: ${errorText(error)}`)
    }
  }

  return {
    stats: () => ({ enabled: true, started, answered, defects, lastStartedAt }),
    brokeBrief: { has: (threadId, askedAt) => broke.has(`${threadId}|${askedAt}`) },
    answering: { has: (threadId) => masked.has(threadId), version: () => version },
    left: { has: (threadId, askedAt) => left.has(`${threadId}|${askedAt}`) },
    onThreadChange: (_machineId, held, next) => start(next, held, false),
    async scan(_machineId, threads) {
      for (const thread of threads) await start(thread, undefined, true)
    },
    async backfill() {
      const answeredBefore = answered
      let remaining = 0
      try {
        for (const thread of await options.threads()) {
          const asked = thread.openUserInput
          const subject = passSubjectOf(subjectOf(thread.threadId), options.policy)
          if (asked === null || asked === undefined || subject === null || (thread.openAsk !== null && thread.openAsk !== undefined)) continue
          if (keptWithOwner(asked.text, options.ownerOnly(subject.repo) ?? OWNER_ONLY_DEFAULT) !== null) continue
          const key = `${thread.threadId}|${asked.askedAt}`
          handled.delete(key)
          left.delete(key)
          broke.delete(key)
          await start(thread, undefined, true)
        }
        while (running.size > 0) await Promise.all([...running])
        for (const thread of await options.threads()) {
          const asked = thread.openUserInput
          if (asked !== null && asked !== undefined && left.has(`${thread.threadId}|${asked.askedAt}`) && broke.has(`${thread.threadId}|${asked.askedAt}`)) remaining += 1
        }
      } catch (error) {
        log(`answer pass: the backfill stopped: ${errorText(error)}`)
      }
      return { answered: answered - answeredBefore, remaining }
    },
    idle: async () => {
      while (running.size > 0) await Promise.all([...running])
    },
  }
}
