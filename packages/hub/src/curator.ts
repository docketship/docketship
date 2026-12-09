// docketship#4072 (reqts/lessons.md § Curator): when a thread settles, the hub reads that one thread's digest and PR facts, makes one model call, and merges the reply into the `lessons` table in code.
// One run per thread, keyed by thread id: `curator_runs` is written `pending` before the work and `final` after it (a failed run included), so a restart runs a pending thread again and never a final one.
// The model call is keyed by the hash of its input and its reply is stored, so a second thread with the same digest replays it. A thread with no correction, no human review comment and no failing check
// makes no call. The model never edits a row: `mergeDeltas` (src/core/lesson-delta.ts) decides which add is an insert and which bumps `seen`.
// The digest is `AgentLink.digest` (docketship#4221): the agent holding the thread builds it from its transcript (packages/agent/src/thread-digest.ts) and an offline agent makes it throw, so the run stays `pending`.
// docketship#4223: the model is shown the stored lessons that share words with its input, and an add that names a shown one as `supersedes` replaces it.
// Not here yet: the real model adapter (docketship#4072 `## Guesses`). The hub receives it as the `curator` field, beside `facts`.
import { DEFAULT_LESSON_POLICY, deriveLesson, type LessonLedger } from '../../../src/core/lesson.ts'
import { CuratorReplySchema, curatorInputHash, ftsQuery, inputIsEmpty, keepShownSupersedes, mergeDeltas, type CuratorInput, type CuratorReply, type LessonCandidate } from '../../../src/core/lesson-delta.ts'
import type { CuratorOutcome, CuratorRunStore, Lesson, LessonStore } from '../../../src/ports/lesson-store.ts'

/** The PR facts and carried lessons the hub holds for a settled thread (reqts/lessons.md, Curator step 2). */
export interface ThreadFacts {
  /** The repo of the thread's story: the repo an add falls back to and the scope of the dedup lookup. */
  repo: string
  /** Review comments written by humans on the thread's PR. */
  reviewComments: string[]
  /** The failing checks on the PR's head, each with its first output line. */
  failingChecks: string[]
  /** The ids and titles of the lessons the thread's brief carried. */
  carried: Array<{ id: string; title: string }>
}

export interface CuratorOptions {
  /** The model call. It reads the input and returns a reply; a throw, or a reply that fails `CuratorReplySchema`, writes nothing and ends the run `final`. */
  curator: (input: CuratorInput) => Promise<unknown>
  /** The digest the agent holding the thread's transcript builds: the user's corrections, failed tool calls with their first error line, and `docketship:` question lines, at most 6 KB. An empty string when there is nothing. A throw leaves the run `pending`. */
  digest: (threadId: string) => Promise<string>
  facts: (threadId: string) => Promise<ThreadFacts>
  lessons: LessonStore
  runs: CuratorRunStore
  /** docketship#4079: called when a thread's run turns `final`; the closed-story fold waits for it. It is not awaited, and a throw is logged. */
  onFinal?: (threadId: string) => void | Promise<void>
  /** Epoch milliseconds. */
  now: () => number
  warn: (message: string) => void
}

/** The most FTS5 candidates one add is scored against. */
const CANDIDATES_PER_ADD = 8
/** The most stored lessons the model is shown. */
const SHOWN_CANDIDATES = 8
const NO_LEDGER: LessonLedger = { promotion: null, supersededBy: null, retired: null }

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function createCurator(options: CuratorOptions) {
  /** The runs in flight, by thread: a second settle event for a thread that is running waits for the first. */
  const running = new Map<string, Promise<CuratorOutcome | undefined>>()

  /** A lesson the thread just sighted becomes active when a second distinct thread has sighted it (#4071's `deriveLesson`); no other state change is made here. */
  function promoteSighted(lesson: Lesson, distinctThreads: number): void {
    if (lesson.state !== 'proposed') return
    const derived = deriveLesson({ state: lesson.state, seen: lesson.seen, helped: lesson.helped, harmed: lesson.harmed, createdAt: lesson.createdAt, lastUsedAt: lesson.lastUsedAt, distinctThreads, distinctStories: 0 }, NO_LEDGER, DEFAULT_LESSON_POLICY, options.now())
    if (derived.storedState === 'active') options.lessons.setState(lesson.id, 'active')
  }

  /** The lessons a curator add may replace. `promoting` and `promoted` rows are carried by a rule PR or a rule file, which a state change here would not remove. */
  const replaceable = (lesson: Lesson): boolean => lesson.state === 'proposed' || lesson.state === 'active'

  /** The repo's replaceable lessons that share a word with the digest or a PR fact, best FTS5 rank first. */
  function shownCandidates({ repo, digest, facts }: Omit<CuratorInput, 'candidates'>): LessonCandidate[] {
    const match = ftsQuery([digest, ...facts.reviewComments, ...facts.failingChecks].join('\n'))
    return options.lessons.candidates(repo, match, SHOWN_CANDIDATES).filter(replaceable).map(({ id, title, text }) => ({ id, title, text }))
  }

  function merge(threadId: string, hash: string, input: CuratorInput, reply: CuratorReply): CuratorOutcome {
    const candidatesFor = (add: { repo: string; title: string; text: string }) =>
      options.lessons.candidates(add.repo, ftsQuery(`${add.title} ${add.text}`), CANDIDATES_PER_ADD).map(({ id, title, text }) => ({ id, title, text }))
    const inserted: string[] = []
    const seen: string[] = []
    for (const step of mergeDeltas(reply.add, candidatesFor)) {
      const now = options.now()
      if (step.kind === 'seen') {
        const sighted = options.lessons.sight(step.id, { threadId, now, bumpSeen: true })
        if (sighted === undefined) continue
        seen.push(step.id)
        promoteSighted(sighted.lesson, sighted.distinctThreads)
        // docketship#4366: the add repeated this row and contradicted another, which the repeated row replaces.
        if (step.supersedes !== undefined) options.lessons.supersede(step.supersedes, step.id)
        continue
      }
      const { text, title, repo, paths, supersedes } = step.add
      const { lesson, created } = options.lessons.add({ text, title, repo, paths, source: { thread: threadId, run: hash }, state: 'proposed', ...(supersedes === undefined ? {} : { supersedes }), now })
      // An exact repeat of a stored text is bumped by `add` itself (and closes the row it names as `supersedes`); only a new row or a repeat needs the sighting event.
      const sighted = options.lessons.sight(lesson.id, { threadId, now, bumpSeen: false })
      if (created) inserted.push(lesson.id)
      else seen.push(lesson.id)
      if (sighted !== undefined) promoteSighted(sighted.lesson, sighted.distinctThreads)
    }
    // docketship#4074: a `harmed` entry counts only for a lesson the brief carried; the store bumps it once per lesson and thread.
    const carried = new Set(input.carried.map((entry) => entry.id))
    const harmed = reply.harmed.filter((entry) => carried.has(entry.id))
    for (const entry of harmed) options.lessons.harm(entry.id, { threadId, now: options.now() })
    return { kind: 'learned', inserted, seen, harmed }
  }

  async function run(threadId: string): Promise<CuratorOutcome | undefined> {
    const existing = options.runs.get(threadId)
    if (existing?.state === 'final') return existing.outcome ?? undefined
    options.runs.put(threadId, { state: 'pending', inputHash: existing?.inputHash ?? null, outcome: null, at: options.now() })
    let input: Omit<CuratorInput, 'candidates'>
    try {
      const [digest, facts] = await Promise.all([options.digest(threadId), options.facts(threadId)])
      input = { repo: facts.repo, digest, facts: { reviewComments: facts.reviewComments, failingChecks: facts.failingChecks }, carried: facts.carried }
    } catch (error) {
      // The inputs were unreachable (the agent holding the transcript is offline): the run stays pending, and a restart tries it again.
      options.warn(`curator: the inputs for ${threadId} were not read: ${message(error)}`)
      return undefined
    }
    const finish = (outcome: CuratorOutcome, inputHash: string | null): CuratorOutcome => {
      options.runs.put(threadId, { state: 'final', inputHash, outcome, at: options.now() })
      const failed = (error: unknown): void => options.warn(`curator: the final-run hook for ${threadId} failed: ${message(error)}`)
      try {
        void Promise.resolve(options.onFinal?.(threadId)).catch(failed)
      } catch (error) {
        failed(error)
      }
      return outcome
    }
    if (inputIsEmpty(input)) return finish({ kind: 'empty' }, null)
    const shown: CuratorInput = { ...input, candidates: shownCandidates(input) }
    const hash = curatorInputHash(shown)
    try {
      const stored = options.runs.reply(hash)
      let reply: CuratorReply
      if (stored !== undefined) reply = CuratorReplySchema.parse(stored)
      else {
        reply = keepShownSupersedes(CuratorReplySchema.parse(await options.curator(shown)), shown)
        options.runs.putReply(hash, reply, options.now())
      }
      return finish(merge(threadId, hash, shown, reply), hash)
    } catch (error) {
      options.warn(`curator: the run for ${threadId} wrote no lesson: ${message(error)}`)
      return finish({ kind: 'failed', message: message(error) }, hash)
    }
  }

  return {
    /** A thread settled. Resolves when the run is final, or pending again after unreachable inputs. Never throws. */
    onSettled(threadId: string): Promise<CuratorOutcome | undefined> {
      const inFlight = running.get(threadId)
      if (inFlight !== undefined) return inFlight
      const started = run(threadId).catch((error: unknown) => {
        options.warn(`curator: the run for ${threadId} failed: ${message(error)}`)
        return undefined
      }).finally(() => running.delete(threadId))
      running.set(threadId, started)
      return started
    },
    /** After a hub restart: runs every thread whose record is still `pending`. */
    async resume(): Promise<void> {
      for (const threadId of options.runs.pending()) await this.onSettled(threadId)
    },
    /** Resolves when every run started so far has ended. A test awaits it. */
    async idle(): Promise<void> {
      await Promise.all([...running.values()])
    },
  }
}
