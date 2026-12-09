// docketship#2703 (reqts/hub-event-derive.md, rule 5): what the hub's launch runner keeps between passes so it never reads every row.
// It takes its consumer's batch from the row feed and folds each changed subject into two structures:
//   - the running-thread counts (`runningThreadsOf`, the one function `runningThreadCount` counts with), per repo and in total, so a pick that spends a thread slot reads a count instead of filtering rows;
//   - the candidate pool: every row some launch pick could take, whatever the caps, the clock and the ledger say now. A pick takes the best N candidates under a slot budget, so a scan over the changed rows
//     alone could start a newer story ahead of an older one that did not change; the pool holds each standing candidate until its row stops being one (a launch moves the row, and the feed names it).
// The pool test is structural on purpose. A gate a clock opens (a retry pause, a cancelled-run window) or a ledger record closes changes no row, so a pool built from what a pick returned at some instant would miss a row
// a later clock makes pickable. Each pick re-checks its own gates over the pool's rows.
import type { Row, SubjectKey } from '../../../src/core/model.ts'
import { stuckOf } from '../../../src/core/retry.ts'
import { CLEANUP_SECTIONS } from '../../../src/launch/autostart.ts'
import { runningThreadsOf, type RunningCounts } from '../../../src/launch/start-queue.ts'
import type { RowFeed } from './row-feed.ts'

/**
 * True when a launch pick could take `row` at some instant: a busy row (a stuck run, a failed launch, a thread to restore, a run on a cleanup thread, a Fix in flight), an idle story autostart or the retry would start,
 * a story in a section a cleanup covers, a needs-you story whose card shows a brief (a rewrite thread, #3583), an idle story asking for an answer (a parked question the `parked-answer` rule may send back), an epic at `need: verify`, a red PR row, or a PR row waiting on review (docketship#2349: an `ai-review` repo's review launch takes it). Every other row (done, held, snoozed, waiting, green) takes no launch.
 */
function isLaunchCandidate(row: Row): boolean {
  if (row.state.kind === 'busy') return true
  const { facts } = row.state
  if (row.kind === 'pr') return facts.kind === 'red' || facts.kind === 'needs-review'
  if (row.kind === 'epic') return facts.kind === 'needs-owner' && facts.need === 'verify'
  if (row.kind !== 'story') return false
  if (stuckOf(row.state) !== null || facts.kind === 'ready') return true
  // docketship#3583: a story whose card shows a current brief may need a rewrite thread; the pick reads the brief's rules.
  if (facts.kind === 'needs-owner' && row.presentation.decision?.brief !== undefined) return true
  if (facts.kind === 'needs-owner' && (facts.need === 'define' || facts.need === 'repro')) return true
  // reqts/parked-answer-pass.md: an idle story asking for an answer may be a parked question outside the owner-only list; the pick reads the question, the repo's list and the autostart gate.
  if (facts.kind === 'needs-owner' && facts.need === 'answer') return true
  // reqts/adopt-orphan-issues.md: an on-hold story may be an orphan the `adopt-orphan` rule files under an epic; the pick reads the issue graph.
  if (facts.kind === 'held' && facts.why.code === 'on-hold-label') return true
  return CLEANUP_SECTIONS.has(row.presentation.section)
}

/** The running counts for one pass. `all` counts every row's threads; `reachable` leaves out the repos in `off`. `inRepo` is one repo's count. */
export interface LaunchCounts {
  all: number
  reachable: number
  inRepo: RunningCounts['inRepo']
}

export interface LaunchPool {
  /** Takes the feed's changed subjects since the last call, folds them into the counts and the pool, and returns the subjects this evaluation covers: the changed ones and the pool. */
  refresh(): Promise<ReadonlySet<SubjectKey>>
  /** The pool's rows as the feed holds them now. */
  rows(): Row[]
  /** One row by key, from the feed. */
  rowOf(key: SubjectKey): Row | undefined
  /** The running-thread counts; `off` holds the repos (lowercase) whose rows no automatic launch reads. */
  counts(off: ReadonlySet<string>): LaunchCounts
}

export function createLaunchPool(feed: RowFeed, consumer: string): LaunchPool {
  const pool = new Set<SubjectKey>()
  /** The threads each running row holds slots with, and that row's repo (lowercase). */
  const slotOf = new Map<SubjectKey, { threadIds: string[]; repo: string }>()
  /** Per running thread: the rows that carry it, by repo. A thread counts once however many rows share it. */
  const threads = new Map<string, Map<string, number>>()

  const release = (key: SubjectKey): void => {
    const held = slotOf.get(key)
    if (held === undefined) return
    slotOf.delete(key)
    for (const threadId of held.threadIds) {
      const repos = threads.get(threadId)
      if (repos === undefined) continue
      const left = (repos.get(held.repo) ?? 0) - 1
      if (left > 0) repos.set(held.repo, left)
      else repos.delete(held.repo)
      if (repos.size === 0) threads.delete(threadId)
    }
  }
  const fold = (key: SubjectKey, row: Row | undefined): void => {
    release(key)
    if (row === undefined) {
      pool.delete(key)
      return
    }
    const threadIds = runningThreadsOf(row)
    if (threadIds.length > 0) {
      const repo = row.repo.toLowerCase()
      slotOf.set(key, { threadIds, repo })
      for (const threadId of threadIds) {
        const repos = threads.get(threadId) ?? new Map<string, number>()
        repos.set(repo, (repos.get(repo) ?? 0) + 1)
        threads.set(threadId, repos)
      }
    }
    if (isLaunchCandidate(row)) pool.add(key)
    else pool.delete(key)
  }

  return {
    async refresh() {
      const batch = await feed.take(consumer)
      for (const key of batch.subjects) fold(key, feed.rowOf(key))
      return new Set([...batch.subjects, ...pool])
    },
    rows() {
      const rows: Row[] = []
      for (const key of pool) {
        const row = feed.rowOf(key)
        if (row !== undefined) rows.push(row)
      }
      return rows
    },
    rowOf: (key) => feed.rowOf(key),
    counts(off) {
      let reachable = 0
      for (const repos of threads.values()) if ([...repos.keys()].some((repo) => !off.has(repo))) reachable += 1
      return { all: threads.size, reachable, inRepo: (repo) => [...threads.values()].filter((repos) => repos.has(repo.toLowerCase())).length }
    },
  }
}
