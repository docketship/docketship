// reqts/picker-sim.md: a deterministic world for the picker simulator. Fake GitHub, fake T3 threads and a fake owner feed the real `deriveRows` and the hub's real `createLaunchRunner`;
// nothing here runs `gh`, git, T3 or the network, and every instant comes from the world's own clock.
import { createLaunchRunner } from '../../packages/hub/src/automation-launch.ts'
import { createRowCache, deriveRows } from '../../src/core/derive.js'
import { decisionFor } from '../../src/core/decision.js'
import { hashOf } from '../../src/core/hash.js'
import { RECOMMENDATION_WRITE_TEXT } from '../../src/core/recommendation-write.js'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type Decision, type IssueFacts, type LaunchKind, type LaunchRecord, type PrSnapshot, type RepoPolicy, type Row, type RunFacts, type ThreadFacts } from '../../src/core/model.js'
import { threadIdFor } from '../../src/launch/ids.js'
import { createEffectClaims } from '../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'
import { issueFacts } from '../helpers/core-row-source.js'
import { withRowFeed } from '../helpers/hub-row-feed.js'
import { prSnapshot, threadFacts } from '../helpers/row-feed.js'
import { createRng, type Rng } from './rng.js'

export const MAX_THREADS = 4
const TICK_MS = 2 * 60_000
export const AUTOSTART_REPO = 'acme/widgets'
const MANUAL_REPO = 'acme/legacy'

/** What one launched fake thread does. */
type Behavior =
  | 'finish' // opens a green PR; the world merges it two ticks later
  | 'park-owner' // parks an owner-only question (spend) in the issue and stops
  | 'park-eng-default' // parks an engineering question that states a default
  | 'park-eng-open' // parks an engineering question with no default
  | 'ask-owner' // asks an owner-only question through AskUserQuestion and waits
  | 'ask-eng' // asks an engineering question through AskUserQuestion and waits
  | 'silent' // ends with no PR, no question, no report
  | 'fail' // the run fails
  | 'exhaust' // the run fails on the model budget
  | 'answer-comply' // an Answer launch: takes the default, clears the park, opens a PR
  | 'answer-park-again' // an Answer launch that parks the same question again
  | 'recommend' // a recommendation-write launch: adds `Claude recommends ...` to the parked bullet and ends, answering nothing
  | 'noop' // a rewrite thread: ends, changes nothing

const BEHAVIORS_OF_STORY: ReadonlyArray<readonly [Behavior, number]> = [
  ['finish', 4], ['park-owner', 2], ['park-eng-default', 3], ['park-eng-open', 3], ['ask-owner', 1], ['ask-eng', 2], ['silent', 2], ['fail', 1], ['exhaust', 1],
]

interface SimThread {
  id: string
  story: number
  behavior: Behavior
  op: string
  startedTick: number
  /** The tick the thread acts (parks, asks, finishes). */
  actAt: number
  state: 'running' | 'asking' | 'ended'
  answered: boolean
  /** The tick the world settles the ended thread; null: it stays unsettled (a silent stop or a failure waits on the owner). */
  settleAt: number | null
  /** The tick the thread ended; null while it runs. */
  endedAt: number | null
  /** Nudges the world has recorded for this thread (the message runner is not wired; a silent ending gets the two it would send). */
  nudges: number
}

interface SimStory {
  number: number
  repo: string
  /** The behaviors of this story's next launches, front first; an empty script finishes. */
  script: Behavior[]
  /** Ticks the owner takes to act on this story's card; null: never. */
  ownerDelay: number | null
}

export interface Card {
  key: string
  repo: string
  story: number
  /** The tick the card's question first appeared. */
  since: number
  decision: Decision
  row: Row
  /** The text the invariants read as the question: the parked or asked text when the facts hold one, else the decision's question. */
  question: string
}

/** The op of the option a card's recommendation leads with (`Reply. The thread gave...`). */
function namedOp(d: Decision): Decision['options'][number]['op'] | undefined {
  const text = d.brief !== undefined && d.brief.recommendation !== '' ? d.brief.recommendation : d.recommendation ?? ''
  const lead = text.trim().split(/\.\s/)[0]?.toLowerCase() ?? ''
  return d.options.find((o) => o.label.toLowerCase() === lead)?.op
}

export interface LaunchLogEntry { tick: number; key: string; op: string; /** The rule behind an answer-with-text launch: the first message tells them apart. */ rule: 'parked-answer' | 'recommendation-write'; fingerprint: string; behavior: Behavior | null }

export interface TickView {
  tick: number
  rows: readonly Row[]
  cards: readonly Card[]
}

export interface World {
  readonly stories: readonly SimStory[]
  readonly launchLog: readonly LaunchLogEntry[]
  readonly tickNo: number
  readonly now: Date
  /** Per story, the behaviors its threads ran, in order. */
  readonly history: ReadonlyMap<number, readonly Behavior[]>
  /** The story a row's work belongs to: a story row's own number, or the story a PR closes. */
  storyOf(key: string): number | null
  tick(): Promise<TickView>
  issue(number: number): IssueFacts
  warnings: string[]
}

const iso = (ms: number): string => new Date(ms).toISOString()
const START = Date.parse('2026-11-18T08:00:00.000Z')

const OWNER_TEXT = (n: number): string => `Should story ${n} upgrade the hosting plan for $200 a month? Options: (a) upgrade; (b) stay on the free plan. Claude's default: (b), because it costs nothing.`
const ENG_DEFAULT = (n: number): string => `Which backoff should the retry of story ${n} use, 1 s or 2 s? Options: (a) 1 s; (b) 2 s. Claude's default: (a), because it is the narrower change.`
const ENG_OPEN = (n: number): string => `Should story ${n} cache the lookup in memory or on disk?`

const parkedText = (behavior: Behavior, n: number): string => (behavior === 'park-owner' || behavior === 'ask-owner' ? OWNER_TEXT(n) : behavior === 'park-eng-default' ? ENG_DEFAULT(n) : ENG_OPEN(n))

function scriptFor(rng: Rng): Behavior[] {
  const script: Behavior[] = [rng.pick(BEHAVIORS_OF_STORY)]
  while (script.length < 3 && script[script.length - 1] !== 'finish') script.push(rng.next() < 0.7 ? 'finish' : rng.pick(BEHAVIORS_OF_STORY))
  return script
}

export interface WorldOptions {
  seed: number
  /** Stories in the autostart repo. */
  stories?: number
  /** Stories in the repo outside autostart; each starts parked on an engineering question. */
  manualStories?: number
}

export function createWorld(options: WorldOptions): World {
  const rng = createRng(options.seed)
  let tickNo = 0
  let clock = START
  const now = (): Date => new Date(clock)
  const warnings: string[] = []
  const stories: SimStory[] = []
  const issues: IssueFacts[] = []
  const prs: PrSnapshot[] = []
  const threads = new Map<string, ThreadFacts>()
  const sims: SimThread[] = []
  const launches: LaunchRecord[] = []
  const automation: AutomationRecord[] = []
  const launchLog: LaunchLogEntry[] = []
  const history = new Map<number, Behavior[]>()
  const seen = new Map<string, number>()
  let prevCards: Card[] = []
  let nextThread = 0
  let nextPr = 1000
  let ids = 0

  const key = (repo: string, n: number): string => `story:${repo}#${n}`
  const issueAt = (n: number): IssueFacts => {
    const found = issues.find((i) => i.number === n)
    if (found === undefined) throw new Error(`no story ${n}`)
    return found
  }
  const patchIssue = (n: number, patch: Partial<IssueFacts>): void => {
    const at = issues.findIndex((i) => i.number === n)
    issues[at] = { ...issues[at]!, ...patch, updatedAt: iso(clock) }
  }
  const patchThread = (id: string, patch: Partial<ThreadFacts>): void => {
    threads.set(id, { ...threads.get(id)!, ...patch, updatedAt: iso(clock) })
  }
  const say = (id: string, text: string): ThreadFacts['messages'] => [{ id: `m-${id}-${tickNo}`, role: 'assistant' as const, createdAt: iso(clock), text, streaming: false, createdBy: null }, ...threads.get(id)!.messages.filter((m) => m.role !== 'assistant' || m.text !== text)].slice(0, 3)
  const setRun = (id: string, status: RunFacts['status'], error?: string): RunFacts[] => threads.get(id)!.runs.map((r, at, all) => (at === all.length - 1 ? { ...r, status, ...(error === undefined ? {} : { error }) } : r))

  // --- the story world ---
  const total = options.stories ?? 10
  for (let n = 1; n <= total; n++) {
    stories.push({ number: n, repo: AUTOSTART_REPO, script: scriptFor(rng), ownerDelay: rng.next() < 0.15 ? null : 2 + rng.int(5) })
    issues.push(issueFacts(AUTOSTART_REPO, n, { labels: ['approved'], title: `Widget story ${n}` }))
  }
  for (let m = 1; m <= (options.manualStories ?? 3); m++) {
    const n = 100 + m
    stories.push({ number: n, repo: MANUAL_REPO, script: scriptFor(rng), ownerDelay: 2 + rng.int(5) })
    issues.push(issueFacts(MANUAL_REPO, n, { labels: ['approved', 'needs-decision'], parked: [ENG_DEFAULT(n)], title: `Legacy story ${n}` }))
  }

  const policy = () => ({
    repos: {
      [AUTOSTART_REPO]: { ...DEFAULT_REPO_POLICY, autostart: { max: 3, labels: ['approved'] } } satisfies RepoPolicy,
      [MANUAL_REPO]: { ...DEFAULT_REPO_POLICY } satisfies RepoPolicy,
    },
  })
  const github = () => ({ issues: [...issues], prs: [...prs], envs: [], problem: null })
  const ledger = () => ({ launches: [...launches], snoozes: [], automation: [...automation], adopted: {} })
  const t3 = () => ({ threads: [...threads.values()], problem: null })

  // --- threads ---
  function startThread(storyKey: string, op: string, text?: string): void {
    const n = Number(storyKey.slice(storyKey.lastIndexOf('#') + 1))
    const story = stories.find((s) => s.number === n)
    if (story === undefined) return
    const behavior: Behavior = op === 'answer-with-text' && text === RECOMMENDATION_WRITE_TEXT ? 'recommend' : op === 'answer-with-text' ? (rng.next() < 0.85 ? 'answer-comply' : 'answer-park-again') : op === 'thread-on-this' ? 'noop' : story.script.shift() ?? 'finish'
    const id = threadIdFor(storyKey, `bbbbbbbb-bbbb-4bbb-8bbb-${(++nextThread).toString(16).padStart(12, '0')}`)
    const kind: LaunchKind = op === 'answer-with-text' ? 'answer' : op === 'thread-on-this' ? 'thread' : op === 'fix' ? 'fix' : 'start'
    launches.push({ threadId: id, subjectKey: storyKey, kind, commandId: null, attempts: 1, branch: null, args: text === undefined ? {} : { text }, createdAt: iso(clock), attemptedAt: iso(clock), sentAt: iso(clock), step: 'thread', errorCode: null, errorText: null, dismissedAt: null })
    threads.set(id, threadFacts(id, {
      createdAt: iso(clock), updatedAt: iso(clock), branch: `story/${n}-sim`,
      runs: [{ status: 'running', ordinal: 1, requestedAt: iso(clock), runId: null }],
      messages: [{ id: `m-${id}-0`, role: 'assistant', createdAt: iso(clock), text: 'On it.', streaming: false, createdBy: null }],
    }))
    sims.push({ id, story: n, behavior, op, startedTick: tickNo, actAt: tickNo + 2 + rng.int(3), state: 'running', answered: false, settleAt: null, endedAt: null, nudges: 0 })
    history.set(n, [...(history.get(n) ?? []), behavior])
    launchLog.push({ tick: tickNo, key: storyKey, op, rule: text === RECOMMENDATION_WRITE_TEXT ? 'recommendation-write' : 'parked-answer', fingerprint: hashOf(issueAt(n).parked[0] ?? ''), behavior })
  }

  function end(sim: SimThread, status: RunFacts['status'], text: string, error?: string): void {
    sim.state = 'ended'
    sim.endedAt = tickNo
    sim.settleAt = sim.behavior === 'silent' || status === 'failed' ? null : tickNo + 2
    patchThread(sim.id, { runs: setRun(sim.id, status, error), messages: say(sim.id, text), openUserInput: null })
  }

  function park(sim: SimThread, behavior: Behavior): void {
    patchIssue(sim.story, { labels: [...new Set([...issueAt(sim.story).labels, 'needs-decision'])], parked: [parkedText(behavior, sim.story)] })
    end(sim, 'completed', 'Parked the question in the issue.')
  }

  function open(sim: SimThread): void {
    const number = ++nextPr
    const repo = issueAt(sim.story).repo
    prs.push(prSnapshot(repo, number, { closes: [key(repo, sim.story)], headRef: `story/${sim.story}-sim`, headSha: `sha-${number}`, createdAt: iso(clock) }))
    patchIssue(sim.story, { closingPrs: [{ repo, number, url: `https://github.com/${repo}/pull/${number}` }] })
    patchThread(sim.id, { pullRequests: [{ repo, number, source: 'created' }] })
    end(sim, 'completed', `Opened PR #${number}. All checks pass.\nYOU CAN SETTLE THIS ISSUE NOW.`)
    mergeAt.set(number, tickNo + 2)
    prStory.set(`pr:${repo}#${number}`, sim.story)
  }
  const prStory = new Map<string, number>()
  const mergeAt = new Map<number, number>()

  function advanceThreads(): void {
    for (const sim of sims) {
      if (sim.state === 'ended') {
        // reqts/picker-sim.md: the hub's message runner sends a silent thread two nudges (budgets.nudgeCap) and the thread answers neither; the world records them, one a tick, so the ending reads `missing` and `retry` picks it.
        if (sim.behavior === 'silent' && sim.nudges < 2 && sim.endedAt !== null && tickNo > sim.endedAt) {
          sim.nudges += 1
          automation.push({ threadId: sim.id, rule: 'nudge', key: `nudge-${sim.nudges}`, value: null, at: iso(clock) } as AutomationRecord)
        }
        if (sim.settleAt !== null && tickNo >= sim.settleAt) {
          sim.settleAt = null
          patchThread(sim.id, { settledAt: iso(clock) })
        }
        continue
      }
      const facts = threads.get(sim.id)!
      if (sim.state === 'running') {
        // A running thread shows activity every tick.
        patchThread(sim.id, { messages: facts.messages.map((m, at) => (at === 0 ? { ...m, createdAt: iso(clock) } : m)) })
        if (tickNo < sim.actAt) continue
      }
      switch (sim.behavior) {
        case 'finish': open(sim); break
        case 'park-owner': case 'park-eng-default': case 'park-eng-open': park(sim, sim.behavior); break
        case 'ask-owner': case 'ask-eng': {
          if (sim.state === 'running') {
            const text = parkedText(sim.behavior, sim.story)
            sim.state = 'asking'
            patchThread(sim.id, { openUserInput: text, openQuestions: [{ question: text, header: 'Decision', multiSelect: false, options: [{ label: 'Option A', description: 'the first' }, { label: 'Option B', description: 'the second' }] }] })
          } else if (sim.answered) open(sim)
          break
        }
        case 'silent': end(sim, 'completed', 'Looked around the code.'); break
        case 'fail': end(sim, 'failed', 'The run failed.', 'T3 crashed while building'); break
        case 'exhaust': end(sim, 'failed', 'The run failed.', 'This request requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 5854.'); break
        case 'answer-comply': {
          patchIssue(sim.story, { labels: issueAt(sim.story).labels.filter((l) => l !== 'needs-decision'), parked: [] })
          open(sim)
          break
        }
        case 'answer-park-again': end(sim, 'completed', 'Parked the question in the issue.'); break
        case 'recommend': {
          const parked = issueAt(sim.story).parked
          patchIssue(sim.story, { parked: parked.map((text, at) => (at === 0 ? `${text} Claude recommends the narrower option, because it is reversible.` : text)) })
          end(sim, 'completed', 'Wrote the recommendation into the parked question.')
          break
        }
        case 'noop': end(sim, 'completed', 'Rewrote nothing.'); break
      }
    }
  }

  function mergePrs(): void {
    for (const [number, at] of [...mergeAt]) {
      if (tickNo < at) continue
      mergeAt.delete(number)
      const pr = prs.find((p) => p.number === number)
      if (pr === undefined) continue
      prs.splice(prs.indexOf(pr), 1)
      const n = Number(pr.closes[0]!.slice(pr.closes[0]!.lastIndexOf('#') + 1))
      patchIssue(n, { state: 'closed', stateReason: 'completed', closedAt: iso(clock), closingPrs: [] })
    }
  }

  // --- the owner ---
  function ownerActs(card: Card): void {
    const story = stories.find((s) => s.number === card.story)
    if (story === undefined || story.ownerDelay === null) return
    if (tickNo - card.since < story.ownerDelay) return
    const sim = sims.filter((s) => s.story === card.story).at(-1)
    if (sim !== undefined && sim.state === 'asking') {
      if (card.decision.pick === undefined && namedOp(card.decision) === undefined) return
      sim.answered = true
      sim.actAt = tickNo + 1
      sim.state = 'running'
      patchThread(sim.id, { openUserInput: null, openQuestions: [] })
      return
    }
    // The owner takes the card's pick, else the option the recommendation leads with. The hub invents no pick (reqts/no-invented-pick.md), so a card with neither
    // gets the owner's own choice: its first enabled option.
    const op = card.decision.pick ?? namedOp(card.decision) ?? card.decision.options.find((o) => o.disabled === undefined)?.op
    if (op === undefined) return
    const k = card.key
    if (op === 'merge') {
      for (const pr of prs.filter((p) => p.closes.includes(k))) mergeAt.set(pr.number, tickNo)
      return
    }
    if (op === 'settle' || op === 'dismiss') {
      for (const s of sims.filter((x) => x.story === card.story)) {
        s.settleAt = null
        patchThread(s.id, { settledAt: iso(clock) })
      }
      return
    }
    if (op === 'answer' || op === 'reply') {
      const parked = issueAt(card.story).parked.length > 0
      if (parked) patchIssue(card.story, { labels: issueAt(card.story).labels.filter((l) => l !== 'needs-decision'), parked: [], questions: [] })
      if (sim !== undefined && sim.state === 'ended' && !threads.get(sim.id)!.settledAt) {
        // The thread is still listed: the answer goes to it and it carries on.
        sim.behavior = parked ? 'answer-comply' : story.script.shift() ?? 'finish'
        sim.state = 'running'
        sim.actAt = tickNo + 2
        sim.settleAt = null
        const facts = threads.get(sim.id)!
        patchThread(sim.id, { runs: [...facts.runs, { status: 'running', ordinal: facts.runs.length + 1, requestedAt: iso(clock), runId: null }], messages: [{ id: `m-${sim.id}-u${tickNo}`, role: 'user' as const, createdAt: iso(clock), text: 'Carry on.', streaming: false, createdBy: null }, ...facts.messages].slice(0, 3) })
      } else if (card.repo === MANUAL_REPO) startThread(k, 'start')
      return
    }
    if (op === 'retry' || op === 'start-new' || op === 'resume' || op === 'start') {
      startThread(k, op)
      return
    }
    if (op === 'approve') patchIssue(card.story, { labels: [...issueAt(card.story).labels, 'approved'] })
  }

  // --- the real runner ---
  const effects = createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now })
  const runner = createLaunchRunner({
    sources: withRowFeed({
      github,
      threads: () => [...threads.values()],
      ledger,
      policy: () => policy() as never,
      startQueue: () => [],
      autostartRepos: () => null,
      disabledRepos: () => [],
      threadLimitPrefs: () => ({}),
      autostartLaunches: () => [],
      settle: async () => undefined,
    }, now),
    holds: async () => true,
    launch: async (storyKey, op, flags) => {
      startThread(storyKey, op, flags?.text)
      return { queued: false }
    },
    admits: async () => undefined,
    stop: async () => undefined,
    restore: async () => undefined,
    startNow: async () => undefined,
    effects,
    machine: 'beta',
    maxThreads: MAX_THREADS,
    now,
    automation: { record: async (_id, record) => void automation.push(record), mark: async () => undefined },
    dismissLaunch: async () => true,
    newId: () => `id-${(ids += 1)}`,
    parkStory: async () => undefined,
    postMergeGh: { noteOnce: async () => undefined, comment: async () => undefined, closingStories: async () => [], body: async () => '' },
    probes: { instanceEnabled: () => false, projectResolves: () => true },
    laneOf: () => null,
    overflow: () => false,
    checks: { run: async () => ({ passed: true }) as never, machineOf: () => 'beta', statuses: async () => [] },
    warn: (line) => void warnings.push(line),
  })

  const cache = createRowCache()
  const derive = (): readonly Row[] => deriveRows({ github: github(), t3: t3(), ledger: ledger(), policy: policy() as never }, now(), cache).rows

  function cardsOf(rows: readonly Row[]): Card[] {
    const out: Card[] = []
    const live = new Set<string>()
    for (const row of rows) {
      if (row.presentation.section !== 'needs-you') continue
      const decision = row.presentation.decision ?? decisionFor(row.state, row.presentation)
      const facts = row.state.facts
      const asking = row.state.kind === 'busy' && row.state.work.kind === 'asking' ? row.state.work.question : null
      const question = asking ?? (facts.kind === 'needs-owner' && facts.need === 'answer' ? facts.detail : decision.question)
      const id = `${row.key}|${hashOf(question)}`
      live.add(id)
      if (!seen.has(id)) seen.set(id, tickNo)
      const story = row.key.startsWith('story:') ? Number(row.key.slice(row.key.lastIndexOf('#') + 1)) : -1
      out.push({ key: row.key, repo: row.repo, story, since: seen.get(id)!, decision, row, question })
    }
    for (const id of [...seen.keys()]) if (!live.has(id)) seen.delete(id)
    return out
  }

  return {
    stories,
    launchLog,
    get tickNo() { return tickNo },
    get now() { return now() },
    history,
    warnings,
    storyOf: (k) => (k.startsWith('story:') ? Number(k.slice(k.lastIndexOf('#') + 1)) : prStory.get(k) ?? null),
    issue: issueAt,
    async tick() {
      tickNo += 1
      clock += TICK_MS
      for (const card of prevCards) ownerActs(card)
      advanceThreads()
      mergePrs()
      await runner.pass()
      const rows = derive()
      prevCards = cardsOf(rows)
      return { tick: tickNo, rows, cards: prevCards }
    },
  }
}
