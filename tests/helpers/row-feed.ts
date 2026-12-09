// #315 stage 3: a `RowSource` and a `PageRowsSource` over the real core, for the tests that drive the bridge's autostart tick and start queue through `createApp`.
// A test describes GitHub (issues, PRs, envs), T3 (threads) and the registry; `deriveRows` runs on every `rederive()` over the ledger the app writes,
// so a row lists exactly the actions the core gives it. Nothing here builds a row by hand.
import { deriveRows } from '../../src/core/derive.js'
import {
  DEFAULT_REPO_POLICY,
  type EnvSnapshot, type GithubSnapshot, type IssueFacts, type LedgerSnapshot, type PolicySnapshot, type PrSnapshot, type RepoPolicy, type Row, type T3Snapshot, type ThreadFacts,
} from '../../src/core/model.js'
import { createLedger, type Ledger } from '../../src/launch/ledger.js'
import { openSnapshotStore, type SnapshotStore } from '../../src/producer/runtime/storage.js'
import { actionTargetOfRow, type ActionTarget } from '../../packages/hub/src/rows/action-target.js'
import { readLedger } from '../../packages/agent/src/source/ledger.js'
import { projectOfRepo } from '../../packages/hub/src/rows/page-rows.js'
import type { PageRowsSource } from './page-rows-source.js'
import { issueFacts, type RowSource } from './core-row-source.js'

export { issueFacts }

/** An open epic issue. */
export function epicFacts(repo: string, number: number, over: Partial<IssueFacts> = {}): IssueFacts {
  return issueFacts(repo, number, { key: `epic:${repo}#${number}`, kind: 'epic', title: `Epic ${number}`, labels: ['epic'], ...over })
}

/** An open, green, non-draft PR on `feature/widgets` into `develop`. `over` replaces any field. */
export function prSnapshot(repo: string, number: number, over: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    key: `pr:${repo}#${number}`, repo, number, title: `feat: pr ${number}`, url: `https://github.com/${repo}/pull/${number}`, isDraft: false, checks: 'success',
    mergeable: 'MERGEABLE', reviewDecision: null, headRef: 'feature/widgets', baseRef: 'develop', headSha: 'headsha1', labels: [], createdAt: '2026-10-08T00:00:00Z',
    body: '', files: [], filesTruncated: false, closes: [], reviewedSha: null, ...over,
  }
}

export function envSnapshot(repo: string, branch: string, over: Partial<EnvSnapshot> = {}): EnvSnapshot {
  return { key: `env:${repo}@${branch}`, repo, branch, sha: 'abcdef1234567', checks: 'failure', ...over }
}

/**
 * A live T3 thread with one running run and one assistant reply a minute ago, which the core reads as `working` at the feed's default clock.
 * `threadId` should be a `dk.` id (`threadIdFor`) to bind to its subject.
 */
export function threadFacts(threadId: string, over: Partial<ThreadFacts> = {}): ThreadFacts {
  return {
    threadId, createdAt: '2026-10-09T11:55:00.000Z', updatedAt: '2026-10-09T11:59:00.000Z', settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null,
    relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [{ status: 'running', ordinal: 1, requestedAt: '2026-10-09T11:55:00.000Z', runId: null }],
    messages: [{ id: `m-${threadId}`, role: 'assistant', createdAt: '2026-10-09T11:59:00.000Z', text: 'On it.', streaming: false, createdBy: null }],
    openUserInput: null, subagents: [], ...over,
  }
}

/** The link T3 serves for a thread in the test environment. */
const ENV_ID = '00000000-0000-4000-8000-000000000001'
const threadUrl = (threadId: string): string => `t3code://threads/${ENV_ID}/${threadId}`

export interface RowFeedInput {
  issues?: IssueFacts[]
  prs?: PrSnapshot[]
  envs?: EnvSnapshot[]
  /** The T3 threads, or a function that lists them at each derive (a fake T3 that gains threads as the test launches them). */
  threads?: ThreadFacts[] | (() => ThreadFacts[])
  /** The picker.db the ledger lives in. Default: a new in-memory one. */
  db?: SnapshotStore
  /** docketship#1043: the ledger the app writes (a shared ledger over `db`). Default: `createLedger(db)`. */
  ledger?: Ledger
  /** docketship#1043: the snapshot each derive reads. Default: `readLedger(db)`. */
  readLedger?: () => LedgerSnapshot
  /** Per-repo policy (key `owner/repo`) laid over the core's default. */
  policy?: Record<string, Partial<RepoPolicy>>
  /** The registry projects that track a repo. Default: none, so every row's project is its repo. */
  projects?: Array<{ dir: string; repo: string }>
  now?: () => Date
  /** #896: the remote environments whose read failed; the T3 snapshot lists them. Default: none. */
  t3Environments?: NonNullable<T3Snapshot['environments']>
  /** The T3 link for a thread id. Default: `threadUrl`. */
  threadUrlFor?: (threadId: string) => string | null
}

export interface RowFeed {
  /** Hand to `createApp({ automation })`. */
  automation: RowSource
  /** Hand to `createApp({ pageRows })`. */
  pageRows: PageRowsSource
  /** The launch ledger the rows read; hand it to `createApp({ ledger })`. */
  ledger: Ledger
  /** Replaces any of the inputs; the next `rederive()` reads them. */
  set(input: Partial<RowFeedInput>): void
  /** How many times `rederive()` ran. */
  readonly derives: number
}

export function rowFeed(input: RowFeedInput = {}): RowFeed {
  const db = input.db ?? openSnapshotStore(':memory:')
  const ledger = input.ledger ?? createLedger(db)
  const snapshot = input.readLedger ?? (() => readLedger(db))
  const state: Required<Omit<RowFeedInput, 'db' | 'ledger' | 'readLedger'>> = {
    issues: [], prs: [], envs: [], threads: [], t3Environments: [], policy: {}, projects: [], now: () => new Date('2026-10-09T12:00:00.000Z'), threadUrlFor: threadUrl,
    ...input,
  }
  let rows: readonly Row[] = []
  let sources: { github: GithubSnapshot; t3: T3Snapshot; at: Date; policy?: PolicySnapshot } | null = null
  let derives = 0
  const derive = (): void => {
    derives++
    const github: GithubSnapshot = { issues: state.issues, prs: state.prs, envs: state.envs, problem: null }
    const t3: T3Snapshot = { threads: typeof state.threads === 'function' ? state.threads() : state.threads, problem: null, ...(state.t3Environments.length === 0 ? {} : { environments: state.t3Environments }) }
    const repos = Object.fromEntries(Object.entries(state.policy).map(([repo, over]) => [repo.toLowerCase(), { ...DEFAULT_REPO_POLICY, ...over }]))
    const at = state.now()
    rows = deriveRows({ github, t3, ledger: snapshot(), policy: { repos } }, at).rows
    sources = { github, t3, at, policy: { repos } }
    for (const listener of listeners) listener()
  }
  const listeners = new Set<() => void>()
  derive()
  const automation: RowSource = {
    rows: () => rows,
    row: (key) => rows.find((r) => r.key === key),
    refresh: async () => derive(),
    rederive: async () => derive(),
  }
  const pageRows: PageRowsSource = {
    rows: () => rows,
    sources: () => sources,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    projects: () => state.projects,
    laggingRepos: () => new Set(),
    githubProblem: () => null,
    tiers: () => ({}),
    threadUrlFor: (threadId) => state.threadUrlFor(threadId),
    buildError: () => null,
  }
  return {
    automation,
    pageRows,
    ledger,
    set({ db: _db, ledger: _ledger, readLedger: _readLedger, ...next }) {
      Object.assign(state, next)
    },
    get derives() {
      return derives
    },
  }
}

/** The `ActionTarget` the app builds for the row `key`, from the feed's snapshots and projects. Throws when the feed has no such row. */
export function targetFor(feed: RowFeed, key: string): ActionTarget {
  const row = feed.automation.row(key)
  const snapshot = feed.pageRows.sources()
  if (row === undefined || snapshot === null) throw new Error(`the feed has no row ${key}`)
  return actionTargetOfRow(row, { project: projectOfRepo(feed.pageRows.projects(), row.repo), github: snapshot.github, automation: feed.ledger.automation() })
}
