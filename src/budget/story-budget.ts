// docketship#1073 (reqts/story-budget.md): each story's launch, turn and hour budget, kept in the bridge's state store so both bridges read one count.
// One change log per story holds `launch`, `turn`, `run-start`, `run-end`, `grant` and `park` entries; the window is every entry after the newest `grant`.
// The first refusal in a window parks the story once: the question under `## Parked` (docketship#4318), a `**Parked:**` comment with the spend, and the `needs-decision` label.
import { isAttemptSubject, storyOfSubject } from '../core/attempt-launch.js'
import { z } from 'zod'
import { ports, type GitHubPort } from '../ports/index.js'
import { answerBudgetQuestions, budgetQuestion, BUDGET_STOPPED, retiredBudgetParkComment, type ParkQuestion } from '../core/park-question.js'
import { addDecisionLabel, rewriteIssueBody, rewriteIssueComments, writeParkedQuestion } from '../github-writes/park-issue.js'
import { LOG_FROM_START, type StateStore } from '../state/state-store.js'
import { DEFAULT_STORY_BUDGET, type StoryBudgetLimits } from './story-budget-limits.js'

import { errorMessage } from '../util/errors.js'
import { ownerName } from '../core/owner.js'
export type { StoryBudgetLimits } from './story-budget-limits.js'

export { storyBudgetFromPrefs } from './story-budget-limits.js'

type BudgetLimit = keyof StoryBudgetLimits

export interface BudgetHit {
  limit: BudgetLimit
  spent: number
  budget: number
}

/** A window's spend: distinct launched threads, turns, and the hours a thread of the story ran (docketship#3186). `parked` is the hit a `park` entry recorded. */
interface StorySpend {
  launches: number
  turns: number
  hours: number
  parked: BudgetHit | null
  /** The cursor of the window's `grant`, or `LOG_FROM_START` before the first one. */
  window: string
}

/** `launch` counts launches, turns and hours; `send` (a wake, nudge, `/goal` or turn) counts turns and hours, since a launched thread may keep running. */
type BudgetCheck = 'launch' | 'send'

const LIMITS = ['launches', 'turns', 'hours'] as const

const EntrySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('launch'), at: z.string(), threadId: z.string() }),
  z.object({ kind: z.literal('turn'), at: z.string() }),
  z.object({ kind: z.literal('run-start'), at: z.string(), threadId: z.string(), ordinal: z.number() }),
  z.object({ kind: z.literal('run-end'), at: z.string(), threadId: z.string(), ordinal: z.number() }),
  z.object({ kind: z.literal('grant'), at: z.string() }),
  z.object({ kind: z.literal('park'), at: z.string(), limit: z.enum(LIMITS), spent: z.number(), budget: z.number() }),
])

/** One entry of a story's budget log: a `launch`, a `turn`, a `run-start`, a `run-end`, a `grant` or a `park`. */
export type StoryBudgetEntry = z.infer<typeof EntrySchema>

/** The log a story's entries go to; `story` is a `story:owner/repo#N` key, any case. */
const storyBudgetLog = (story: string): string => `story-budget:${story.toLowerCase()}`

const LOG_MAX = 1000
const READ_PAGE = 500
/** A park claim frees itself after this long, so a bridge whose GitHub write failed lets the next refusal try again. */
const PARK_CLAIM_MS = 10 * 60_000
/** A counted run keeps its claim past the 72-hour window, so no bridge counts it twice. */
const RUN_CLAIM_MS = 30 * 24 * 60 * 60_000

/** A run a thread of the story has going, as the bridge's thread facts show it: `since` is when T3 requested the run. */
export interface RunningRun {
  threadId: string
  ordinal: number
  since: string
}

const runKey = (threadId: string, ordinal: number): string => `${threadId}#${ordinal}`

interface WindowScan {
  spend: StorySpend
  /** The runs the window holds a `run-start` for, by `threadId#ordinal`. */
  started: Map<string, { threadId: string; ordinal: number }>
  /** The runs the window holds a `run-end` for. */
  ended: Set<string>
}

/** Pure: the hours of the union of `[start, end]` stretches, so two threads running at once count once. */
function unionHours(stretches: Array<[number, number]>): number {
  let total = 0
  let reach = -Infinity
  for (const [from, to] of stretches.sort((a, b) => a[0] - b[0])) {
    const begin = Math.max(from, reach)
    if (to > begin) total += to - begin
    reach = Math.max(reach, to)
  }
  return total / 3_600_000
}

/** Pure: the window after the newest `grant`. An entry that does not parse is skipped. Hours are the stretches between a `run-start` and its `run-end` (an open run counts to `now`), clamped to the grant. */
function scanWindow(entries: ReadonlyArray<{ cursor: string; entry: unknown }>, now: Date): WindowScan {
  const parsed = entries.flatMap((e) => {
    const p = EntrySchema.safeParse(e.entry)
    return p.success ? [{ cursor: e.cursor, entry: p.data }] : []
  })
  const grantAt = parsed.map((e) => e.entry.kind).lastIndexOf('grant')
  const grant = grantAt === -1 ? null : parsed[grantAt]
  const window = grant?.cursor ?? LOG_FROM_START
  const floor = grant === null || grant === undefined ? -Infinity : Date.parse(grant.entry.at)
  const threads = new Set<string>()
  const starts = new Map<string, { threadId: string; ordinal: number; at: number }>()
  const ends = new Map<string, number>()
  let turns = 0
  let parked: BudgetHit | null = null
  for (const { entry } of parsed.slice(grantAt + 1)) {
    if (entry.kind === 'launch') threads.add(entry.threadId)
    if (entry.kind === 'turn') turns++
    if (entry.kind === 'run-start' && Number.isFinite(Date.parse(entry.at)) && !starts.has(runKey(entry.threadId, entry.ordinal))) starts.set(runKey(entry.threadId, entry.ordinal), { threadId: entry.threadId, ordinal: entry.ordinal, at: Date.parse(entry.at) })
    if (entry.kind === 'run-end' && Number.isFinite(Date.parse(entry.at)) && !ends.has(runKey(entry.threadId, entry.ordinal))) ends.set(runKey(entry.threadId, entry.ordinal), Date.parse(entry.at))
    if (entry.kind === 'park' && parked === null) parked = { limit: entry.limit, spent: entry.spent, budget: entry.budget }
  }
  const nowMs = now.getTime()
  const stretches: Array<[number, number]> = [...starts].map(([key, run]): [number, number] => [Math.max(run.at, Number.isFinite(floor) ? floor : run.at), Math.min(ends.get(key) ?? nowMs, nowMs)])
  const started = new Map([...starts].map(([key, run]) => [key, { threadId: run.threadId, ordinal: run.ordinal }]))
  return { spend: { launches: threads.size, turns, hours: unionHours(stretches), parked, window }, started, ended: new Set(ends.keys()) }
}

/** Every entry of a story's budget log, oldest first. */
async function readLog(store: Pick<StateStore, 'readAfter'>, story: string): Promise<Array<{ cursor: string; entry: unknown }>> {
  const log = storyBudgetLog(story)
  const entries: Array<{ cursor: string; entry: unknown }> = []
  for (let cursor = LOG_FROM_START; ; ) {
    const page = await store.readAfter(log, cursor, { count: READ_PAGE })
    entries.push(...page)
    const last = page.at(-1)
    if (page.length < READ_PAGE || last === undefined) return entries
    cursor = last.cursor
  }
}

/** Pure: the limit a window has hit for `check`, or null. A parked window stays hit until a grant. */
function budgetHit(spend: StorySpend, limits: StoryBudgetLimits, check: BudgetCheck): BudgetHit | null {
  if (spend.parked !== null) return spend.parked
  if (check === 'launch' && spend.launches >= limits.launches) return { limit: 'launches', spent: spend.launches, budget: limits.launches }
  if (spend.turns >= limits.turns) return { limit: 'turns', spent: spend.turns, budget: limits.turns }
  if (spend.hours >= limits.hours) return { limit: 'hours', spent: spend.hours, budget: limits.hours }
  return null
}

const SINGULAR: Record<BudgetLimit, string> = { launches: 'launch', turns: 'turn', hours: 'hour' }
const amount = (limit: BudgetLimit, n: number): string => (limit === 'hours' ? n.toFixed(1) : String(n))

/** `its launch budget ran out (8 of 8 launches)`. */
export function describeHit(hit: BudgetHit): string {
  return `its ${SINGULAR[hit.limit]} budget ran out (${amount(hit.limit, hit.spent)} of ${hit.budget} ${hit.limit})`
}

/** The comment that parks a story; `**Parked:**` makes the issue read parked (src/producer/issue-graph/classify.ts) until a later comment that is not Claude's, or until a granted launch retires it. */
function parkComment(spend: StorySpend, limits: StoryBudgetLimits, hit: BudgetHit): string {
  return [
    `**Parked:** ${BUDGET_STOPPED} ${describeHit(hit)}.`,
    '',
    `Spend since the last budget grant: ${spend.launches} launches, ${spend.turns} turns, ${spend.hours.toFixed(1)} hours.`,
    `Budget: ${limits.launches} launches, ${limits.turns} turns, ${limits.hours} hours.`,
    '',
    ownerName() + " grants a new budget by pressing a button on this story's row in the picker.",
  ].join('\n')
}

/**
 * A budget park's GitHub writes. `park`: the question, the comment, then the `needs-decision` label. A failed question write is warned and the park goes on:
 * the comment still gives the card its question, and a body that refuses every write would otherwise never park. A failed comment or label parks again later.
 * `answerPark` marks an open budget question answered and retires the park's comment (docketship#4421), so label sync drops the label.
 */
export function issueParker(gh: Pick<GitHubPort, 'run'>, now: () => Date, warn: (message: string) => void): Required<Pick<StoryBudgetDeps, 'park' | 'answerPark'>> {
  const issueOf = (story: string): { repo: string; number: number } => {
    const ref = /^story:([^#\s]+\/[^#\s]+)#(\d+)$/i.exec(story)
    if (ref === null) throw new Error(`not a story key: ${story}`)
    return { repo: ref[1]!, number: Number(ref[2]) }
  }
  return {
    park: async (story, comment, question) => {
      const { repo, number } = issueOf(story)
      await writeParkedQuestion(gh, repo, number, question).catch((error) => warn(`story budget: the park question of ${story} was not written: ${errorMessage(error)}`))
      await gh.run(['api', `repos/${repo}/issues/${number}/comments`, '-X', 'POST', '-f', `body=${comment}`], { repo })
      await addDecisionLabel(gh, repo, number)
    },
    answerPark: async (story, grantedAt) => {
      const { repo, number } = issueOf(story)
      const answer = `a new budget window was granted on ${(grantedAt ?? now().toISOString()).slice(0, 10)}.`
      await rewriteIssueBody(gh, repo, number, (body) => answerBudgetQuestions(body, answer))
      await rewriteIssueComments(gh, repo, number, (body) => retiredBudgetParkComment(body, answer))
    },
  }
}

export interface StoryBudgetDeps {
  store: Pick<StateStore, 'append' | 'readAfter' | 'setIfAbsent'>
  /** Default: `DEFAULT_STORY_BUDGET`. A function is read on each check, so a saved change applies to the next launch (docketship#2347). */
  limits?: StoryBudgetLimits | (() => StoryBudgetLimits)
  now: () => Date
  /** Writes the park for `story` (a `story:owner/repo#N` key): `question` under `## Parked`, `comment`, and the label; `issueParker` in the hub. */
  park: (story: string, comment: string, question: ParkQuestion) => Promise<void>
  /** docketship#4318: a launch after a grant answers the park's question and retires its comment. Absent: both stay as they are. */
  answerPark?: (story: string, grantedAt?: string) => Promise<void>
  /** This bridge's name in a park claim. */
  holder: string
  warn: (message: string) => void
  /** docketship#2337: called with each entry after it is appended; the hub writes a journal event from it. A throw or a rejection is warned and changes no budget answer. The bridges pass none. */
  onEntry?: (story: string, entry: StoryBudgetEntry) => void | Promise<void>
}

export interface StoryBudget {
  readonly limits: StoryBudgetLimits
  spend(story: string): Promise<StorySpend>
  /** The limit the story's window has hit for `check`, or null. The first hit in a window parks the story. */
  check(story: string, check: BudgetCheck): Promise<BudgetHit | null>
  /** Counts `threadId` as one launch of the window; a thread counted before is not counted again. */
  recordLaunch(story: string, threadId: string): Promise<void>
  /**
   * docketship#3186: the story's hours are the hours its threads run. `running` is every run of the story the caller's thread facts show running now: a run
   * not yet in the window gets a `run-start` at its `since`, and a run the window started and `running` no longer holds gets a `run-end` now. A run the window
   * never saw start is not counted, since nothing says when it ended. Repeated calls and two bridges add no second entry for a run.
   */
  recordRuns(story: string, running: readonly RunningRun[]): Promise<void>
  /** Counts one turn, then checks the window as a send; a hit parks the story. The answer does not wait for the park's GitHub writes (docketship#4422); `settled` does. */
  recordTurn(story: string): Promise<{ spend: StorySpend; hit: BudgetHit | null }>
  /** docketship#1097: counts run `ordinal` of a thread whose provider has no Stop hook as one turn, once across bridges and restarts. Returns whether this call counted it. */
  recordRun(story: string, threadId: string, ordinal: number): Promise<boolean>
  /** Opens a new window: a button the owner pressed on the story. */
  grant(story: string): Promise<void>
  /** Resolves when every park that `recordTurn` left running has finished, whether it wrote or failed. */
  settled(): Promise<void>
}

export function createStoryBudget(deps: StoryBudgetDeps): StoryBudget {
  const limitsOf = (): StoryBudgetLimits => (typeof deps.limits === 'function' ? deps.limits() : (deps.limits ?? DEFAULT_STORY_BUDGET))
  const scan = async (story: string): Promise<WindowScan> => scanWindow(await readLog(deps.store, story), deps.now())
  const read = async (story: string): Promise<StorySpend> => (await scan(story)).spend
  const append = async (story: string, entry: StoryBudgetEntry): Promise<string> => {
    const cursor = await deps.store.append(storyBudgetLog(story), entry, LOG_MAX)
    try {
      await deps.onEntry?.(story, entry)
    } catch (error) {
      deps.warn(`story budget: the ${entry.kind} entry for ${story} was not journaled: ${errorMessage(error)}`)
    }
    return cursor
  }
  /** One bridge writes the park of a window: the claim picks it, and its `park` entry marks the window parked. */
  const parkOnce = async (story: string, spend: StorySpend, hit: BudgetHit): Promise<void> => {
    if (!(await deps.store.setIfAbsent(`story-budget-park:${story.toLowerCase()}:${spend.window}`, deps.holder, PARK_CLAIM_MS))) return
    try {
      await deps.park(story, parkComment(spend, limitsOf(), hit), budgetQuestion({ spent: describeHit(hit), window: spend.window }))
      await append(story, { kind: 'park', at: deps.now().toISOString(), ...hit })
    } catch (error) {
      deps.warn(`story budget: could not park ${story}: ${errorMessage(error)}`)
    }
  }
  /**
   * docketship#4318: a thread that launched in a granted window answers the budget question. The grant itself does not: a press the hub queues grants first, and an
   * answered question would drop `needs-decision` and make the row refuse that press. Every launch of the window tries, with or without a `park` entry, since a park
   * that failed halfway left its question open. A failure warns and never fails the launch.
   */
  const answerGranted = async (story: string): Promise<void> => {
    if (deps.answerPark === undefined) return
    try {
      const spend = await read(story)
      if (spend.window !== LOG_FROM_START && spend.parked === null) await deps.answerPark(story)
    } catch (error) {
      deps.warn(`story budget: the park question of ${story} was not answered: ${errorMessage(error)}`)
    }
  }
  /** The parks `recordTurn` started and did not wait for (docketship#4422). */
  const background = new Set<Promise<void>>()
  /** `wait: false` starts the park and returns at once: the Stop hook gives the turn answer 2 s, and a park runs four `gh` calls. */
  const verdict = async (story: string, spend: StorySpend, check: BudgetCheck, wait = true): Promise<BudgetHit | null> => {
    const hit = budgetHit(spend, limitsOf(), check)
    if (hit === null || spend.parked !== null) return hit
    if (wait) {
      await parkOnce(story, spend, hit)
      return hit
    }
    const run: Promise<void> = parkOnce(story, spend, hit)
      .catch((error) => deps.warn(`story budget: could not park ${story}: ${errorMessage(error)}`))
      .finally(() => background.delete(run))
    background.add(run)
    return hit
  }
  return {
    get limits() {
      return limitsOf()
    },
    spend: read,
    check: async (story, check) => verdict(story, await read(story), check),
    recordLaunch: async (story, threadId) => {
      await append(story, { kind: 'launch', at: deps.now().toISOString(), threadId })
      await answerGranted(story)
    },
    recordTurn: async (story) => {
      await append(story, { kind: 'turn', at: deps.now().toISOString() })
      const spend = await read(story)
      return { spend, hit: await verdict(story, spend, 'send', false) }
    },
    recordRuns: async (story, running) => {
      const { started, ended } = await scan(story)
      const live = new Set(running.map((r) => runKey(r.threadId, r.ordinal)))
      const now = deps.now()
      for (const run of running) {
        if (started.has(runKey(run.threadId, run.ordinal))) continue
        const since = Date.parse(run.since)
        await append(story, { kind: 'run-start', at: new Date(Number.isFinite(since) ? Math.min(since, now.getTime()) : now.getTime()).toISOString(), threadId: run.threadId, ordinal: run.ordinal })
      }
      for (const [key, run] of started) {
        if (live.has(key) || ended.has(key)) continue
        await append(story, { kind: 'run-end', at: now.toISOString(), threadId: run.threadId, ordinal: run.ordinal })
      }
    },
    recordRun: async (story, threadId, ordinal) => {
      // The claim holds for as long as the window's `turn` entries can, so a restart or the other bridge does not count the run again.
      if (!(await deps.store.setIfAbsent(`story-budget-run:${story.toLowerCase()}:${threadId}:${ordinal}`, deps.holder, RUN_CLAIM_MS))) return false
      await append(story, { kind: 'turn', at: deps.now().toISOString() })
      return true
    },
    grant: async (story) => {
      await append(story, { kind: 'grant', at: deps.now().toISOString() })
    },
    settled: async () => {
      while (background.size > 0) await Promise.all([...background])
    },
  }
}

/** The stories a row's spend counts against: a story row itself, a PR row's closing stories, nothing for an epic or env row. */
export function budgetStoriesOf(subject: string, prs: ReadonlyArray<{ key: string; closes: readonly string[] }>): string[] {
  // docketship#4101: an attempt spends from its story's budget.
  if (isAttemptSubject(subject)) return [storyOfSubject(subject)]
  if (subject.startsWith('story:')) return [subject]
  if (subject.startsWith('pr:')) return [...(prs.find((p) => p.key === subject)?.closes ?? [])].filter((s) => s.startsWith('story:'))
  return []
}

/** The body of a turn answer, from the hub's `POST /api/limits/budget:turn`: counts one turn for `story` (`owner/repo#N`) and says whether the window has now hit a limit. */
export async function recordStoryTurn(budget: Pick<StoryBudget, 'recordTurn' | 'limits'>, story: string) {
  const { spend, hit } = await budget.recordTurn(`story:${story}`)
  return { stop: hit !== null, ...(hit === null ? {} : { reason: describeHit(hit) }), spend, budget: budget.limits }
}

const TurnAnswerSchema = z.object({ stop: z.boolean(), reason: z.string().optional() })
export type TurnVerdict = z.infer<typeof TurnAnswerSchema>

/** How long the Stop hook waits for the hub before it leaves the stop to the other rules. */
const TURN_TIMEOUT_MS = 2_000

type TurnFetcher = (url: string, init: RequestInit) => Response | Promise<Response>
type TurnRecorder = (ref: { owner: string; repo: string; number: number }) => Promise<TurnVerdict | null>

/** docketship#2363: the Stop hook's side of the hub's `POST /api/limits/budget:turn`, with the hub's bearer token; null when the hub does not answer, answers an error, or answers a shape it does not know. */
export function hubTurnRecorder(hub: { url: string; token: string }, fetcher: TurnFetcher = (url, init) => ports().env.fetch(url, init)): TurnRecorder {
  return postedTurnRecorder(`${hub.url.replace(/\/+$/, '')}/api/limits/budget:turn`, { authorization: `Bearer ${hub.token}` }, fetcher)
}

function postedTurnRecorder(url: string, auth: Record<string, string>, fetcher: TurnFetcher): TurnRecorder {
  return async (ref) => {
    try {
      const res = await fetcher(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...auth },
        body: JSON.stringify({ story: `${ref.owner}/${ref.repo}#${ref.number}` }),
        signal: AbortSignal.timeout(TURN_TIMEOUT_MS),
      })
      if (!res.ok) return null
      const parsed = TurnAnswerSchema.safeParse(await res.json())
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }
}
