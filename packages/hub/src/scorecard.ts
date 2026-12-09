// docketship#4095 (reqts/agent-scorecard.md): the accumulator. It reads events the hub already has and adds each one's delta (`src/core/scorecard.ts`) to the day rows:
// - the hub store's `ledger` changes (auto-merge and Fix records) and `prs` changes (a Fix PR turning green), each from a saved cursor, so a restart resumes and rebuilds nothing;
// - a `pull_request closed` delivery, with one GitHub read of that PR (a closed PR has no `prs` row);
// - the row log's transitions (the answer wait), and each derive's list of rows (a wait whose row left it ends).
// docketship#4209: a read that fails, or a closed PR a gap read removed from the open set with no delivery, is kept as a fact and read again on a later wake, so a hub stop or a failed read loses no event.
// `docketship scorecard backfill` has the hub feed the same functions from the ledger rows, GitHub's closed PRs and the row log's day files.
import { z } from 'zod'
import {
  agentOpened, answerDelta, autoMergedDelta, awaitsAnswer, dayOf, fixDelta, fixEventKey, fixTryOf, handsOffDelta, isFixRule, isLaunchRetryRule, repoOfRowSubject, revertedDelta, revertTargetsOf,
  type FixRecord, type ScorecardDelta, type ScorecardPr,
} from '../../../src/core/scorecard.ts'
import { closingIssuesFromBody } from '../../../src/github-mirror/closing-keywords.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import type { HubKind, HubStore } from '../../../src/ports/hub-store.ts'
import { isAgentCommit, isMergeCommit } from '../../../src/producer/pr-graph/human-commits.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { ArchivedEntry } from './rows/row-log-archive.ts'

// ---- The GitHub reads -------------------------------------------------------------------------------------------------------------------------------------------------

const PR_FIELDS = 'number title body mergedAt closedAt closingIssuesReferences(first:1){nodes{number}} head:commits(last:1){nodes{commit{statusCheckRollup{state}}}} commits(first:100){nodes{commit{authoredDate parents{totalCount} authors(first:10){nodes{user{login}}}}}}'
const PR_QUERY = `query ScorecardPr($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){${PR_FIELDS}}}}`
const SEARCH_QUERY = `query ScorecardClosedPrs($q:String!,$after:String){search(query:$q,type:ISSUE,first:25,after:$after){issueCount pageInfo{hasNextPage endCursor}nodes{... on PullRequest{${PR_FIELDS}}}}}`

const PrNodeSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  body: z.string(),
  mergedAt: z.string().nullable(),
  closedAt: z.string().nullable(),
  closingIssuesReferences: z.object({ nodes: z.array(z.unknown()) }),
  head: z.object({ nodes: z.array(z.object({ commit: z.object({ statusCheckRollup: z.object({ state: z.string() }).nullable() }) })) }),
  commits: z.object({ nodes: z.array(z.object({ commit: z.object({ authoredDate: z.string(), parents: z.object({ totalCount: z.number() }), authors: z.object({ nodes: z.array(z.object({ user: z.object({ login: z.string() }).nullable() }).nullable()) }) }) })) }),
})
const PrReadSchema = z.object({ data: z.object({ repository: z.object({ pullRequest: PrNodeSchema }) }) })
const SearchReadSchema = z.object({ data: z.object({ search: z.object({ issueCount: z.number(), pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }), nodes: z.array(PrNodeSchema) }) }) })

const prOf = (repo: string, node: z.infer<typeof PrNodeSchema>): ScorecardPr => ({
  number: node.number,
  title: node.title,
  body: node.body,
  mergedAt: node.mergedAt,
  closedAt: node.closedAt,
  closesStory: node.closingIssuesReferences.nodes.length > 0 || closingIssuesFromBody(node.body, repo).length > 0,
  headGreen: node.head.nodes[0]?.commit.statusCheckRollup?.state === 'SUCCESS',
  commits: node.commits.nodes.map(({ commit }) => ({ authoredAt: commit.authoredDate, agent: isAgentCommit(commit.authors.nodes), merge: isMergeCommit(commit.parents) })),
})

export interface ScorecardGitHub {
  /** The PR as GitHub holds it now. */
  pr(repo: string, number: number): Promise<ScorecardPr>
  /** The PRs of `repo` closed from `from` to `to`, merged or not, each once. */
  closedBetween(repo: string, from: Date, to: Date): Promise<ScorecardPr[]>
}

export function scorecardGitHub(gh: Pick<GitHubPort, 'run'>): ScorecardGitHub {
  const graphql = async (repo: string, query: string, fields: string[]): Promise<unknown> => JSON.parse((await gh.run(['api', 'graphql', '-f', `query=${query}`, ...fields], { repo })).stdout) as unknown
  return {
    async pr(repo, number) {
      const [owner, name] = repo.split('/')
      const read = PrReadSchema.parse(await graphql(repo, PR_QUERY, ['-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`]))
      return prOf(repo, read.data.repository.pullRequest)
    },
    async closedBetween(repo, from, to) {
      const found = new Map<number, ScorecardPr>()
      // One search covers the whole window: GitHub charges each page by the shape it asks for, so a search a day would spend most of the hour's budget on empty days.
      const read = async (start: number, end: number): Promise<void> => {
        const q = `q=repo:${repo} is:pr is:closed closed:${new Date(start).toISOString()}..${new Date(end).toISOString()}`
        for (let after: string | null = null; ; ) {
          const page: z.infer<typeof SearchReadSchema> = SearchReadSchema.parse(await graphql(repo, SEARCH_QUERY, ['-f', q, ...(after === null ? [] : ['-f', `after=${after}`])]))
          const { search } = page.data
          if (search.issueCount > SEARCH_CAP && end - start > 1000) {
            const middle = start + Math.floor((end - start) / 2)
            await read(start, middle)
            await read(middle, end)
            return
          }
          for (const node of search.nodes) found.set(node.number, prOf(repo, node))
          if (!search.pageInfo.hasNextPage || search.pageInfo.endCursor === null) return
          after = search.pageInfo.endCursor
        }
      }
      await read(from.getTime(), to.getTime())
      return [...found.values()]
    },
  }
}

// ---- The accumulator --------------------------------------------------------------------------------------------------------------------------------------------------

const PAGE = 500
/** GitHub's search returns at most this many results; a window with more is read in halves. */
const SEARCH_CAP = 1000

const LedgerRecordSchema = z.object({ threadId: z.string(), rule: z.string(), key: z.string().nullable(), value: z.string().nullable(), at: z.string() })
const FixRecordSchema = z.object({ rule: z.string(), sha: z.string(), value: z.string().nullable(), at: z.string() })
const PrRowSchema = z.object({ state: z.literal('open'), checks: z.literal('success'), headSha: z.string(), ext: z.object({ mergeable: z.string().optional(), checksAt: z.string().optional() }).passthrough().optional() })
const SnapshotSchema = z.object({ section: z.unknown(), need: z.unknown() })

const FIX_FACT = 'fix:'
const AUTO_FACT = 'auto-merge'
const MERGED_FACT = 'merged-day'
/** docketship#4098: an agent PR's title, kept with its merge day so the auto-merge and revert events can name it. */
const TITLE_FACT = 'title'
/** A Fix PR a person opened: its green turns are not read again. */
const PERSON_FACT = 'person-pr'
const WAIT_FACT = 'answer-since'
/** docketship#4209: a closed PR whose read has not succeeded, and a green PR whose read failed. Each holds `{ since, due, at? }`: when it was first held, when it is read next, and the green turn's time. */
const CLOSED_FACT = 'closed-unread'
const GREEN_FACT = 'green-unread'
const PendingSchema = z.object({ since: z.string(), due: z.string(), at: z.string().optional() })
interface Pending {
  since: string
  due: string
  at?: string | undefined
}
/** A failed read is tried again after this wait. */
const RETRY_AFTER_MS = 5 * 60_000
/** A PR a gap read dropped from the open set waits this long for its delivery, whose read then covers it. */
const GAP_GRACE_MS = 2 * 60_000
/** A read that has failed this long is dropped; `docketship scorecard backfill` is the repair for it. */
const GIVE_UP_MS = 3 * 86_400_000
/** One wake makes at most this many retry reads. */
const RETRIES_PER_WAKE = 25

const prSubject = (repo: string, number: number): string => `${repo}#${number}`

export interface ScorecardDeps {
  store: HubStore
  /** Null: the hub has no `gh`, so only the answer wait and the auto-merge facts are kept. */
  github: ScorecardGitHub | null
  now(): Date
  warn(message: string): void
  /** Told of each delta that changed a day row. */
  onWrote?: (delta: ScorecardDelta) => void
}

export interface Scorecard {
  /** Reads the ledger and PR changes since the saved cursors. Runs after any read already queued. */
  wake(): Promise<void>
  /** A `pull_request closed` delivery, merged or not. */
  prClosed(pr: { repo: string; number: number }): Promise<void>
  /** A core row transition the row log wrote. */
  rowTransition(subject: string, after: Record<string, unknown>, at: string): void
  /** The lowercase subjects of the rows one derive listed. A row that holds a wait and is not listed ends it at `at`. A derive that lists no row ends nothing. A row whose wait ended that way, and that is listed again reading `needs-you / answer`, opens a new wait at `at`: the row log holds its old snapshot, so the return logs no transition (docketship#4662). */
  rowsObserved(present: ReadonlySet<string>, at: string, snapshots: ReadonlyMap<string, Record<string, unknown>>): void
  /** Forgets the subjects held in memory, so the next wake reads them from the store again. Another scorecard (a backfill) wrote to it. */
  refresh(): void
  /** The explicit whole-window run: every ledger record, each repo's PRs closed from `since` to `until`, and the answer waits `history` (the row log's day files from `since` on) holds. Returns the reads that failed. */
  backfill(input: { repos: readonly string[]; since: Date; until: Date; history: () => Promise<readonly ArchivedEntry[]> }): Promise<string[]>
  /** Drops the queued reads. The hub's close waits for no `gh` call: a read still running fails on the closed store and warns. */
  stop(): void
}

export function createScorecard(deps: ScorecardDeps): Scorecard {
  const { store, github } = deps
  const tables = store.scorecard
  let queue: Promise<void> = Promise.resolve()
  let wakeQueued = false
  let stopped = false
  /** One read at a time, in the order the events arrived; a failed one warns and the next still runs. */
  const enqueue = (what: string, work: () => Promise<void>): Promise<void> => {
    queue = queue.then(() => (stopped ? undefined : work())).catch((error: unknown) => deps.warn(`scorecard: ${what} failed: ${errorMessage(error)}`))
    return queue
  }
  // The subjects that hold each queue or wait fact, read from the store once and kept here; a fact write below keeps them current.
  const held = new Map<string, Set<string>>()
  const subjectsOf = (name: string): Set<string> => {
    let subjects = held.get(name)
    if (subjects === undefined) {
      subjects = new Set(tables.subjectsWith(name))
      held.set(name, subjects)
    }
    return subjects
  }
  const putFact = (subject: string, name: string, value: string): void => {
    tables.putFact(subject, name, value)
    subjectsOf(name).add(subject)
  }
  const dropFact = (subject: string, name: string): void => {
    tables.deleteFact(subject, name)
    subjectsOf(name).delete(subject)
  }
  const pendingOf = (name: string, subject: string): Pending | null => {
    const raw = tables.fact(subject, name)
    if (raw === null) return null
    try {
      const parsed = PendingSchema.safeParse(JSON.parse(raw))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }
  const hold = (name: string, subject: string, pending: Pending): void => putFact(subject, name, JSON.stringify(pending))
  /** Holds `subject` for another read after `delay`; its first-held time stays. */
  const readLater = (name: string, subject: string, delay: number, at?: string): void => {
    const now = deps.now()
    const before = pendingOf(name, subject)
    const when = at ?? before?.at
    hold(name, subject, { since: before?.since ?? now.toISOString(), due: new Date(now.getTime() + delay).toISOString(), ...(when === undefined ? {} : { at: when }) })
  }
  const add = (delta: ScorecardDelta | null): void => {
    if (delta !== null && tables.add(delta)) deps.onWrote?.(delta)
  }
  const countAutoMerge = (repo: string, number: number): void => {
    const day = tables.fact(prSubject(repo, number), MERGED_FACT)
    if (day !== null && tables.fact(prSubject(repo, number), AUTO_FACT) !== null) add(autoMergedDelta(repo, number, day, tables.fact(prSubject(repo, number), TITLE_FACT) ?? undefined))
  }

  /** Keeps what an auto-merge or Fix record says about its PR. The record and the merge arrive in either order, so each side counts the auto-merge when it is the second. */
  function noteRecord(id: string, data: unknown): void {
    const parsed = LedgerRecordSchema.safeParse(data)
    if (!parsed.success) return
    const { threadId, rule, key, value, at } = parsed.data
    if (key === null) return
    // A launch retry names its PR in `key` (its `threadId` is the stuck thread); every other rule names it in `threadId`.
    const match = /^pr:(.+)#(\d+)$/.exec(isLaunchRetryRule(rule) ? key : threadId)
    if (match?.[1] === undefined || match[2] === undefined) return
    const repo = match[1].toLowerCase()
    const number = Number(match[2])
    if (rule === 'auto-merge' && value === null) {
      tables.putFact(prSubject(repo, number), AUTO_FACT, at)
      countAutoMerge(repo, number)
    } else if (isFixRule(rule)) tables.putFact(prSubject(repo, number), `${FIX_FACT}${id}`, JSON.stringify({ rule, sha: key, value, at } satisfies FixRecord))
  }

  const fixRecords = (subject: string): FixRecord[] =>
    tables.facts(subject).flatMap(({ name, value }) => (name.startsWith(FIX_FACT) ? [FixRecordSchema.parse(JSON.parse(value))] : []))

  function endFix(repo: string, pr: ScorecardPr, end: { kind: 'green' | 'merged' | 'closed'; at: string }): void {
    const fix = fixTryOf(fixRecords(prSubject(repo, pr.number)), end.at)
    if (fix !== null) add(fixDelta(repo, pr, fix, end))
  }

  /** A merged Revert PR adds a hit to the first auto-merged PR it may name. A person's Revert counts too: the metric is about the PR it names. */
  function countRevert(repo: string, pr: ScorecardPr): void {
    for (const target of revertTargetsOf(repo, pr.title, pr.body)) {
      const number = 'number' in target ? target.number : Number(tables.fact(`title:${repo}`, target.title) ?? Number.NaN)
      const day = Number.isInteger(number) ? tables.fact(prSubject(repo, number), MERGED_FACT) : null
      if (day !== null && tables.fact(prSubject(repo, number), AUTO_FACT) !== null) return add(revertedDelta(repo, number, day, tables.fact(prSubject(repo, number), TITLE_FACT) ?? undefined))
    }
  }

  /** Everything a closed PR adds: the revert it makes, its own merge, and the end of its first Fix. */
  function applyClosed(repo: string, pr: ScorecardPr): void {
    if (pr.mergedAt !== null) {
      countRevert(repo, pr)
      if (agentOpened(pr)) {
        tables.putFact(prSubject(repo, pr.number), MERGED_FACT, dayOf(pr.mergedAt))
        tables.putFact(prSubject(repo, pr.number), TITLE_FACT, pr.title)
        tables.putFact(`title:${repo}`, pr.title, String(pr.number))
        add(handsOffDelta(repo, pr))
        countAutoMerge(repo, pr.number)
      }
      endFix(repo, pr, { kind: 'merged', at: pr.mergedAt })
    } else if (pr.closedAt !== null) endFix(repo, pr, { kind: 'closed', at: pr.closedAt })
  }

  /** Reads a PR whose row went green once and ends its first Fix when GitHub's rollup of every check agrees. Throws when the read fails. */
  async function readGreen(gh: ScorecardGitHub, repo: string, number: number, at: string): Promise<void> {
    const subject = prSubject(repo, number)
    const first = fixTryOf(fixRecords(subject), deps.now().toISOString())
    const pr = await gh.pr(repo, number)
    // The row's `checks` follows the latest check delivered, so one passing check reads `success` while others run: GitHub's rollup of them all decides.
    if (!agentOpened(pr)) putFact(subject, PERSON_FACT, '1')
    else if (pr.headGreen && first !== null) endFix(repo, pr, { kind: 'green', at: Date.parse(at) < Date.parse(first.firstAt) ? deps.now().toISOString() : at })
  }

  /** A `prs` row that reads green: when a Fix has moved the head since its first launch, the PR is read once and the Fix ends. A read that fails is held and tried again on a later wake (docketship#4209). */
  async function noteGreen(key: string, data: unknown): Promise<void> {
    const row = PrRowSchema.safeParse(data)
    const match = /^(.+)#(\d+)$/.exec(key)
    if (github === null || !row.success || row.data.ext?.mergeable === 'CONFLICTING' || match?.[1] === undefined || match[2] === undefined) return
    const repo = match[1].toLowerCase()
    const number = Number(match[2])
    const subject = prSubject(repo, number)
    if (tables.counted(fixEventKey(repo, number)) || tables.fact(subject, PERSON_FACT) !== null) return
    const at = row.data.ext?.checksAt ?? deps.now().toISOString()
    const first = fixTryOf(fixRecords(subject), deps.now().toISOString())
    if (first === null || first.firstSha === row.data.headSha) return
    try {
      await readGreen(github, repo, number, at)
      if (subjectsOf(GREEN_FACT).has(subject)) dropFact(subject, GREEN_FACT)
    } catch (error) {
      deps.warn(`scorecard: green PR ${subject} not read: ${errorMessage(error)}`)
      readLater(GREEN_FACT, subject, RETRY_AFTER_MS, at)
    }
  }

  /** A PR a gap read took out of the open set: no delivery may name it, so its closing is read once its delivery has had `GAP_GRACE_MS` to arrive. */
  function noteGone(key: string): void {
    const match = /^(.+)#(\d+)$/.exec(key)
    if (github === null || match?.[1] === undefined || match[2] === undefined) return
    const subject = prSubject(match[1].toLowerCase(), Number(match[2]))
    if (tables.fact(subject, MERGED_FACT) !== null || subjectsOf(CLOSED_FACT).has(subject)) return
    const now = deps.now()
    hold(CLOSED_FACT, subject, { since: now.toISOString(), due: new Date(now.getTime() + GAP_GRACE_MS).toISOString() })
  }

  /** The held reads that are due, oldest subject first, at most `RETRIES_PER_WAKE`: a read that fails is held again; one that has failed for `GIVE_UP_MS` is dropped. */
  async function retryPending(gh: ScorecardGitHub): Promise<void> {
    let budget = RETRIES_PER_WAKE
    for (const name of [CLOSED_FACT, GREEN_FACT]) {
      for (const subject of [...subjectsOf(name)]) {
        const pending = pendingOf(name, subject)
        const match = /^(.+)#(\d+)$/.exec(subject)
        const nowMs = deps.now().getTime()
        if (pending === null || match?.[1] === undefined || match[2] === undefined) {
          dropFact(subject, name)
        } else if (nowMs - Date.parse(pending.since) > GIVE_UP_MS) {
          deps.warn(`scorecard: ${subject} was not read for 3 days and is dropped; \`docketship scorecard backfill\` counts it`)
          dropFact(subject, name)
        } else if (Date.parse(pending.due) <= nowMs) {
          if (budget <= 0) return
          budget -= 1
          const repo = match[1]
          const number = Number(match[2])
          try {
            if (name === CLOSED_FACT) applyClosed(repo, await gh.pr(repo, number))
            else if (!tables.counted(fixEventKey(repo, number)) && tables.fact(subject, PERSON_FACT) === null) await readGreen(gh, repo, number, pending.at ?? deps.now().toISOString())
            dropFact(subject, name)
          } catch (error) {
            deps.warn(name === CLOSED_FACT ? `scorecard: the closed PR ${subject} failed: ${errorMessage(error)}` : `scorecard: green PR ${subject} not read: ${errorMessage(error)}`)
            readLater(name, subject, RETRY_AFTER_MS)
          }
        }
      }
    }
  }

  async function drain(kind: HubKind & ('ledger' | 'prs'), visit: (key: string, data: unknown) => void | Promise<void>, gone?: (key: string) => void): Promise<void> {
    const consumer = `scorecard:${kind}`
    for (;;) {
      const page = store.changedSince(kind, store.readCursor(consumer), PAGE)
      for (const item of page.items) {
        if (!item.deleted) await visit(item.key, item.data)
        else gone?.(item.key)
      }
      if (page.items.length > 0) store.saveCursor(consumer, page.cursor)
      if (!page.more) return
      // The first read of a live store is many pages of synchronous writes: the hub's other work runs between them.
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
  /** The ledger first: a green PR is judged against the Fix records written before it. */
  const readChanges = async (): Promise<void> => {
    await drain('ledger', noteRecord)
    await drain('prs', noteGreen, noteGone)
    if (github !== null) await retryPending(github)
  }

  /** The wait of one row: it opens when the row first reads `needs-you / answer` and ends at the first transition that does not. */
  function noteWait(waits: { get(subject: string): string | null; set(subject: string, since: string | null): void }, subject: string, after: unknown, at: string): void {
    const repo = repoOfRowSubject(subject)
    const row = SnapshotSchema.safeParse(after)
    if (repo === null || !row.success) return
    const key = subject.toLowerCase()
    const since = waits.get(key)
    if (awaitsAnswer(row.data)) {
      if (since === null) waits.set(key, at)
    } else if (since !== null) {
      add(answerDelta(repo, key, since, at))
      waits.set(key, null)
    }
  }
  /** The subjects whose wait `rowsObserved` ended because the row left the derive; each leaves the set when its row is listed again. */
  const vanished = new Set<string>()
  const heldWaits = {
    get: (subject: string) => tables.fact(subject, WAIT_FACT),
    set: (subject: string, since: string | null) => (since === null ? dropFact(subject, WAIT_FACT) : putFact(subject, WAIT_FACT, since)),
  }

  /** Replays the day files' transitions apart from the held waits, then holds each wait still open at the end, so the live log can end it. */
  function backfillWaits(history: readonly ArchivedEntry[], since: Date, until: Date): void {
    const open = new Map<string, string>()
    const waits = { get: (subject: string) => open.get(subject) ?? null, set: (subject: string, at: string | null) => (at === null ? void open.delete(subject) : void open.set(subject, at)) }
    // A wait that ends after `until` is not counted, and is not held as open either.
    const ended = new Set<string>()
    for (const line of history) {
      const at = Date.parse(line.at)
      if (line.layer !== 'core' || line.kind !== 'transition' || at < since.getTime()) continue
      if (at <= until.getTime()) noteWait(waits, line.subject, line.entry.after, line.at)
      else {
        const row = SnapshotSchema.safeParse(line.entry.after)
        if (row.success && !awaitsAnswer(row.data)) ended.add(line.subject.toLowerCase())
      }
    }
    for (const [subject, at] of open) if (!ended.has(subject) && heldWaits.get(subject) === null) heldWaits.set(subject, at)
  }

  return {
    wake() {
      // Commits arrive in bursts: one queued read covers every change before it starts.
      if (!wakeQueued) {
        wakeQueued = true
        void enqueue('the change read', () => {
          wakeQueued = false
          return readChanges()
        })
      }
      return queue
    },
    prClosed: ({ repo, number }) => {
      const subject = prSubject(repo.toLowerCase(), number)
      // Held before the read is queued, so a failed read or a stop leaves the PR for a later wake. The read itself runs in `retryPending`, after the ledger and PR changes.
      if (github !== null && !stopped) {
        const now = deps.now().toISOString()
        hold(CLOSED_FACT, subject, { since: pendingOf(CLOSED_FACT, subject)?.since ?? now, due: now })
      }
      return enqueue(`the closed PR ${subject}`, readChanges)
    },
    rowTransition(subject, after, at) {
      try {
        noteWait(heldWaits, subject, after, at)
      } catch (error) {
        deps.warn(`scorecard: the transition of ${subject} was not counted: ${errorMessage(error)}`)
      }
    },
    rowsObserved(present, at, snapshots) {
      if (present.size === 0) return
      try {
        for (const subject of [...subjectsOf(WAIT_FACT)])
          if (!present.has(subject)) {
            noteWait(heldWaits, subject, { section: 'gone', need: null }, at)
            vanished.add(subject)
          }
        for (const subject of [...vanished]) {
          if (!present.has(subject)) continue
          vanished.delete(subject)
          const after = snapshots.get(subject)
          if (after !== undefined) noteWait(heldWaits, subject, after, at)
        }
      } catch (error) {
        deps.warn(`scorecard: the vanished rows were not read: ${errorMessage(error)}`)
      }
    },
    refresh() {
      held.clear()
    },
    async backfill({ repos, since, until, history }) {
      // Every ledger record, whatever the saved cursor: a merge read below needs its PR's records.
      for (const record of store.listLedger('automation:')) noteRecord(record.id, record.data)
      const failed: string[] = []
      const closed: Array<{ repo: string; pr: ScorecardPr; at: number }> = []
      for (const repo of repos.map((r) => r.toLowerCase())) {
        try {
          if (github === null) throw new Error('no gh')
          for (const pr of await github.closedBetween(repo, since, until)) {
            const at = Date.parse(pr.mergedAt ?? pr.closedAt ?? '')
            if (at >= since.getTime() && at <= until.getTime()) closed.push({ repo, pr, at })
          }
        } catch (error) {
          failed.push(`${repo} closed PRs: ${errorMessage(error)}`)
        }
      }
      // Oldest first, so a reverted PR is known before the Revert that names it.
      for (const { repo, pr } of closed.sort((a, b) => a.at - b.at)) applyClosed(repo, pr)
      // Read after GitHub answered: a wait the hub ended while the searches ran is then read as ended, not held open again.
      backfillWaits(await history(), since, until)
      return failed
    },
    stop() {
      stopped = true
    },
  }
}
