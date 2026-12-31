// #2046: the hub's GitHub mirror and the `repos` read services over it. The mirror core, its state-store adapter and the
// backfiller are the ones the bridge uses (src/github-mirror); the hub only wires them. A gap read goes through the
// backfiller, on the repo's App installation token when the injected broker has one and on the `gh` login otherwise (docketship#5156).
import { BadRequest, GeneralError, MethodNotAllowed, NotFound, Unavailable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import { z, type ZodType } from 'zod'
import type { Health } from '../../../src/core/health.ts'
import type { RepoPolicy, SourceProblem } from '../../../src/core/model.ts'
import { NO_INSTALLATION } from '../../../src/github-app/app-write-gh.ts'
import { FrameSchema } from '../../../src/github-app/relay-source.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.ts'
import { createBackfiller, heldIsNewer, type Backfiller } from '../../../src/github-mirror/backfill.ts'
import { fetchGraphAsync, fetchIssueAsync, type IssueRead } from '../../../src/producer/issue-graph/fetch.ts'
import { fetchPrWork, fetchPushedBranch, type PushedBranch, type RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.ts'
import { createGhBackfillSource, type GhBackfillSourceOptions } from '../../../src/github-mirror/adapters/gh-backfill.ts'
import { graphIssueToMirror, lacksAuthorAssociation, lacksBlockerCount, lacksSubIssueReason, openPrToMirror, reduceIssueExt, workFromMirror } from '../../../src/github-mirror/adapters/picker.ts'
import { otherRepo } from '../../../src/github-mirror/reduce-edge.ts'
import { createGithubMirror, type GithubMirror } from '../../../src/github-mirror/router.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.ts'
import { PolicySchema, type PolicyValues } from '../../../src/policy/keys.ts'
import { journeysOf } from '../../../src/policy/approvals.ts'
import { readRepoFile, REPO_FILE_PATH, type RepoFileHeld } from '../../../src/policy/repo-file.ts'
import { featureMapPathOf } from '../../../src/verify/feature-entry.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import { findPage, type FindOptions } from './find.ts'
import { FeatureMapRecordSchema, readFeatureMap, type FeatureMapRecord } from './github-read/feature-map.ts'
import { createHubMirrorStore } from './hub-mirror-store.ts'
import { storeRepo } from './hub-records.ts'
import { readCheckRuns, type CheckRun } from './github-read/check-runs.ts'
import { readCommitStatuses, type CommitStatus } from './github-read/commit-statuses.ts'
import { IssuesQuerySchema, MirrorIssueSchema, MirrorPullSchema, PullChecksSchema, PullsQuerySchema } from './schemas.ts'
import type { PrComment } from './pr-comment.ts'
import type { ReviewerReply } from './reviewer-reply.ts'

const DEFAULT_LIMIT = 10
const MAX_LIMIT = 100
const DEFAULT_COOLDOWN_MS = 60_000

export interface HubGithubOptions {
  /** Where the mirror persists (the hub's `StateStore`; memory in tests). */
  store: StateStore
  /** The GitHub port a backfill reads through. Without it a gap read answers 503. */
  gh?: Pick<GitHubPort, 'run'>
  /** Hands out the App installation token for a repo. Absent, or a null, empty or blank token: the read runs on the `gh` login (docketship#5156). Must be an `app` broker. */
  broker?: TokenBroker
  /** The repos (`owner/name`, any case) the hub serves: the registry's repos in production. A route or frame for another repo is 404 or ignored and never backfills. */
  repos: readonly string[] | (() => readonly string[])
  /** The repos (lowercase) switched off in Settings (`settings:disabled-repos`). Their failed reads leave no problem and mark nothing down. Default none. */
  disabledRepos?: () => readonly string[]
  /** docketship#4014, #4029: the check runs and the legacy commit statuses of one commit, for `repos/:owner/:name/pulls/:number/checks`. Default: two `gh api` reads through the hub's reader (none without `gh`, so the route answers 503). A test injects a fake. */
  readChecks?: (repo: string, sha: string) => Promise<{ runs: CheckRun[]; statuses: CommitStatus[] }>
  /** The environment a backfill's `gh` child runs in. Its `GH_TOKEN`, `GITHUB_TOKEN` and enterprise variants are dropped before the broker's token is set. Injected; this module reads no environment. Default empty. */
  baseEnv?: NodeJS.ProcessEnv
  /** The issue and PR reads a backfill makes; a test injects fakes. Default: the picker's own reads. */
  readGraph?: GhBackfillSourceOptions['readGraph']
  readWork?: GhBackfillSourceOptions['readWork']
  /** #2230: the single-issue and single-PR reads a write is followed by. Default: the bridge's own (`fetchIssueAsync`, `fetchPrWork`). A test injects fakes. */
  readIssue?: (repo: string, number: number, gh: Pick<GitHubPort, 'run'>) => Promise<IssueRead>
  readPr?: (repo: string, held: RepoWorkHeld, number: number, gh: Pick<GitHubPort, 'run'>) => Promise<RepoWorkHeld>
  /** The clock (epoch milliseconds) and the window of the per-repo read cooldown: at most one GitHub read per repo in this window, whatever asked for it. Default `Date.now` and 60 s. */
  now?: () => number
  cooldownMs?: number
  log?: (message: string) => void
  /** #2584 P2: the hub's SQLite store. It holds every issue and PR the mirror saves, and the snapshot reads them from it (`HubGithub.snapshotRead`); the state store holds the mirror's meta and change log. Absent: the state store holds all of it. */
  hubStore?: HubStore
  /** docketship#4513: true for a held closed issue the backfill keeps past its 30-day window (a story whose merge sha waits on a deploy). Default: none. */
  keepClosed?: (issue: MirrorIssue, repo: string) => boolean
  /** The health registry the hub reports its dependencies through: a failed backfill writes `github` degraded (never down), a good one writes it up. */
  health?: Health
  /**
   * docketship#2610: called after the mirror applies a `pull_request` delivery that closed a PR by merging it (`issue-stale` runs on this event). It is not awaited, so a slow reader never delays
   * the mirror; a throw or a rejection is logged and never fails the delivery.
   */
  onMerged?: (pr: { repo: string; number: number; title: string; body: string }) => void | Promise<void>
  /**
   * docketship#2610: called after the mirror applies an `issues` delivery that closed an issue (`closed-with-open-pr` runs on this event). Like `onMerged` it is not awaited, and a throw or a rejection is
   * logged and never fails the delivery.
   */
  onIssueClosed?: (issue: { repo: string; number: number }) => void | Promise<void>
  /** docketship#4403: called after the mirror applies a `pull_request` delivery that closed a PR, merged or not. Like `onMerged` it is not awaited, and a throw or a rejection is logged and never fails the delivery. */
  onPrClosed?: (pr: { repo: string; number: number; /** docketship#4075: the delivery closed the PR by merging it. */ merged: boolean; /** docketship#4855: the PR's head branch and URL, when the delivery names the branch. */ head?: { ref: string; url: string } }) => void | Promise<void>
  /**
   * reqts/self-healing.md `promotion-cap`: called after the mirror applies a `pull_request` delivery that opened a PR (the hub closes a repo's promotion PRs beyond the newest three on this event).
   * Like `onMerged` it is not awaited, and a throw or a rejection is logged and never fails the delivery.
   */
  onPrOpened?: (pr: { repo: string; number: number; headRef: string; baseRef: string }) => void | Promise<void>
  /**
   * Called after an `issue_comment` delivery that created a comment on an open PR, written by a person (not a bot) and carrying no docketship marker. The hub sends it to the PR's thread
   * (`pr-comment.ts`). Like `onMerged` it is not awaited, and a throw or a rejection is logged and never fails the delivery.
   */
  onPrComment?: (comment: PrComment) => void | Promise<void>
  /**
   * docketship#306 (reqts/approvals-reviewer-reply.md): called after the mirror applies a delivery that is a person's reply on a held PR or its story: a `pull_request_review` of state `commented`,
   * or an `issue_comment` created on an open PR or an open issue. The hub moves the reviewer's waiting label and wakes the story (`reviewer-reply.ts`). Like `onMerged` it is not awaited, and a throw or a rejection is logged and never fails the delivery.
   */
  onReviewerReply?: (reply: ReviewerReply) => void | Promise<void>
  /**
   * reqts/self-healing.md `ci-startup-failure`: called after the mirror applies a `check_suite` delivery whose action is `completed`. Like `onMerged` it is not awaited, and a throw or a rejection is
   * logged and never fails the delivery.
   */
  onCheckSuiteCompleted?: (suite: { repo: string; headSha: string; conclusion: string; pullRequests: number[] }) => void | Promise<void>
  /**
   * docketship#4084: called after the mirror applies a delivery that finished a check on a commit: a completed `check_run` or `check_suite`, or a `status` that is no longer `pending`. The merge batch
   * reads a candidate's checks on it. It is not awaited, and a throw is logged and never fails the delivery.
   */
  onCommitChecked?: (commit: { repo: string; sha: string }) => void
  /**
   * docketship#140: called after the mirror applies an `issues`, `pull_request`, `issue_comment`, `pull_request_review_comment` or `pull_request_review` delivery, with the delivery's repo, event and state patch. The hub masks private terms in the text it carries
   * (`public-redact.ts`). Like `onMerged` it is not awaited, and a throw or a rejection is logged and never fails the delivery.
   */
  onDeliveredText?: (delivery: { repo: string; event: string; state: unknown }) => void | Promise<void>
  /**
   * docketship#154: called after a backfill read or a single-issue read writes issues to the mirror, with the repo and the issues it changed. The hub masks private terms in the issue bodies and
   * comments they carry (`public-redact.ts`), since a write whose delivery the relay dropped reaches the hub only this way. Not awaited; a throw or a rejection is logged and never fails the read.
   */
  onIssuesRead?: (read: { repo: string; issues: ReadonlyArray<{ number: number; body: string; comments: ReadonlyArray<{ body: string }> }> }) => void | Promise<void>
  /** #2631: called after each entry the hub appends to the mirror's change log (a delivery, a read-back, a backfill). The live feed wakes on it, since the rows stamp reads that log. A throw is ignored. */
  onMirrorChange?: () => void
  /** docketship#4090: called with a repo and its override file's policy (null: absent or invalid) after each read and stored load; idempotent, not awaited. */
  onRepoFile?: (repo: string, policy: PolicyValues | null) => void
  /** reqts/approvals-policy.md: the repo's `journeys` from the layers below its override file (the workspace default config, then its `projects.json` entry), as the policy snapshot resolves them. The repo file's own `journeys` replaces it. Absent: no inherited value. */
  journeys?: (repo: string) => RepoPolicy['journeys']
}

/** What `applyDelivery` did: whether the mirror applied the frame's state patch, and whether a backfill then ran. */
export interface DeliveryOutcome {
  applied: boolean
  backfilled: boolean
}

/** One issue or PR a write touched. */
export interface ReadTarget {
  kind: 'issue' | 'pr'
  number: number
}

export interface HubGithub {
  /** Applies one relay frame (an object, or the JSON text the relay sends). A frame that is not a delivery carrying an event and a state patch changes nothing. */
  applyDelivery(frame: unknown): Promise<DeliveryOutcome>
  /** One forced backfill of an allowlisted `repo` (any case, read under the allowlist's spelling) through the per-repo read window and the hub's reader. Reads nothing (both false) for a repo not in the allowlist, inside the window, or with no reader configured. */
  refreshRepo(repo: string, options?: { whole?: boolean }): Promise<{ issues: boolean; prs: boolean }>
  /**
   * #2230: the read after a write, as the bridge's `readNow` and `readPrNow`: each target issue or PR of an allowlisted `repo` is read alone through the hub's reader and written to the mirror
   * (a number GitHub no longer lists as open or at all leaves it), so the next rows read shows the write. Never throws (the write already happened): `failed` holds one message per target
   * that could not be read, or one for the whole call when the hub has no reader (no `gh`).
   */
  readBack(repo: string, targets: readonly ReadTarget[]): Promise<{ failed: string[] }>
  /** #2230: the repo's override file read afresh (a conditional read through the hub's reader, not the held copy), for the merge method. A failed read keeps and returns the held policy. */
  readRepoFile(repo: string): Promise<PolicyValues | null>
  /** #2230: `gh` on the repo's App installation token, or on the `gh` login for a repo the App does not cover (a call names its repo in `opts.repo`); undefined when the hub has no `gh`. The merger's reads run on it. */
  readGh: Pick<GitHubPort, 'run'> | undefined
  /** The services `createHubApp` mounts under `repos/:owner/:name/...`, keyed by service path. */
  services: Record<'repos/:owner/:name' | 'repos/:owner/:name/issues' | 'repos/:owner/:name/pulls' | 'repos/:owner/:name/pulls/:number/checks', object>
  mirror: GithubMirror
  /** #2584 P2: where `readGithubSnapshot` reads one repo's issues and PRs: the hub store, or the mirror (the state store) when the hub has no hub store. */
  snapshotRead: {
    issues(repo: string): Promise<MirrorIssue[]>
    prs(repo: string): Promise<MirrorPr[]>
    /**
     * docketship#3327: the store-backed read only. Per table, a count that moves whenever a write changes one of the repo's issues or PRs; equal counts from two calls mean the table read the
     * same records. Called before `issues` or `prs`, so a write that lands between the two moves the next call's count.
     */
    versions?(repo: string): { issues: number; prs: number }
    /**
     * docketship#3379: the store-backed read only. The numbers of the repo's issues that a write moved after `version` (an `issues` count `versions` returned), ascending, as of the last
     * `versions` call: a write after that call shows in the next one.
     */
    issuesMovedSince?(repo: string, version: number): number[]
    /** docketship#3379: the store-backed read only. One issue of the repo as the store holds it, or undefined when the store holds none (never written, or removed). */
    issue?(repo: string, number: number): MirrorIssue | undefined
    /** docketship#4957: the store-backed read only. The numbers of the repo's PRs that a write moved after `version` (a `prs` count `versions` returned), ascending, as of the last `versions` call. */
    prsMovedSince?(repo: string, version: number): number[]
    /** docketship#4957: the store-backed read only. One PR of the repo as the store holds it, or undefined when the store holds none (never written, or removed). */
    pr?(repo: string, number: number): MirrorPr | undefined
  }
  /** The repo's committed override policy (`.github/docketship.yml`) as the last backfill or the stored copy read it, or null. No call: the policy snapshot reads it. */
  repoFile(repo: string): PolicyValues | null
  /** docketship#4794: the feature names of the repo's feature map as the last backfill or the stored copy read it; undefined when the hub holds no map for the repo. */
  knownFeatures(repo: string): ReadonlySet<string> | undefined
  /** docketship#4794: per repo (lowercase) with a held map, a value that moves only when its feature names move. The incremental derive's gate and its diff read it. */
  featureMapStates(): ReadonlyMap<string, string>
  /** Reads the stored repo files and feature maps into memory; the hub calls it once at start so a restart serves what it last fetched. */
  loadRepoFiles(): Promise<void>
  /** The repos the hub serves now, in the allowlist's spelling. */
  repos(): string[]
  /** Counts this hub's writes to the mirror (an applied delivery, a backfill); equal values from two reads mean no write of this hub's between them. */
  version(): number
  /** #2739, #2765: counts the meta saves (a delivery or a backfill) that changed a held marker-ref state in a repo's meta. The incremental derive's gate reads it, since the meta is an input the hub store does not hold. */
  markerRefsVersion(): number
  /** `version()` plus the hub-store commits that wrote issues or PRs: moves whenever the records `snapshotRead` serves can have changed, including a write that bypassed this hub's mirror. */
  snapshotVersion(): number
  /** The problem the last backfill of a repo left, as the bridge's `githubProblem` words it (`repo-unreadable` with the error's message); null when every repo's last read succeeded. */
  problem(): SourceProblem | null
  /** docketship#2161: the repos (lowercase) whose last read failed on a rate limit, as the bridge's `laggingRepos` marks a rate-limited repo. The page marks each of their rows `lagging`. */
  laggingRepos(): ReadonlySet<string>
  /** docketship#2161: the repos (lowercase) whose last read failed for another reason, with its message, as the bridge's `unreadableRepos` maps `failingRepos`. The page marks each of their rows `unreadable`. */
  unreadableRepos(): ReadonlyMap<string, string>
  /** docketship#2362: how the repo's reads went, for the Settings card: when the last read succeeded (epoch ms), and the current run of failed reads with its first line, start, and rate-limit reset. */
  readHealth(repo: string): RepoReadHealth
}

interface RepoReadHealth {
  readAt: number | null
  failing: { message: string; since: number; rateLimited: boolean; resetAt: string | null } | null
}

/** The most stdout bytes a backfill `gh` run keeps (#2069). Node's 1 MiB default fails on a large repo; a caller's own `maxBuffer` wins. */
const HUB_GH_MAX_BUFFER = 64 * 1024 * 1024

const LOGIN_TOKEN_VARS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']
/** A repo's override file as the hub stores it beside the mirror (same record the bridge's publisher writes: `gh:<repo>:meta`, field `file`; the hub's store is under `hub:`). */
const StoredFileSchema = z.object({ policy: PolicySchema.nullable(), etag: z.string().nullable(), checkedAt: z.number(), invalid: z.string().optional() })
const fileKey = (lowerRepo: string): string => `gh:${lowerRepo}:meta`

const GITHUB_NAME = /^[A-Za-z0-9_.-]+$/

/** What `:token` and the checks route answer when no App installation covers the repo. Reads fall back to the `gh` login (docketship#5156); writes keep this answer (reqts/hub-row-actions.md, write identity). */
export { NO_INSTALLATION }
const uncovered = (message: string): boolean => message.includes(NO_INSTALLATION)
/** #4396: `:token` answers this when the mint fails. A thread writes on the stored login only after `NO_INSTALLATION`, so the two never share words. */
export const TOKEN_MINT_FAILED = 'The GitHub App token request failed; the hub log names the cause'

const isName = (value: string): boolean => GITHUB_NAME.test(value) && value !== '.' && value !== '..'

/** docketship#5156: what a read on the `gh` login answers when that login is signed out on the hub machine. */
export const GH_SIGNED_OUT = 'The gh login on the hub machine is not signed in; run gh auth login there'
const SIGNED_OUT = /gh auth login|not logged in/i
const signedOut = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false
  const stderr: unknown = (error as { stderr?: unknown }).stderr
  return SIGNED_OUT.test(`${error.message}\n${typeof stderr === 'string' ? stderr : ''}`)
}

/**
 * docketship#5156: the hub's `gh` reader. A call whose repo the App broker hands a token for runs with `GH_TOKEN` set to that installation token (the login's token variables dropped);
 * any other call (no broker, or a repo the App is not installed on) runs on the hub machine's `gh` login. A signed-out login throws `GH_SIGNED_OUT`.
 */
const readerGh = (gh: Pick<GitHubPort, 'run'>, broker: TokenBroker | undefined, baseEnv: NodeJS.ProcessEnv): Pick<GitHubPort, 'run'> => ({
  async run(args, opts) {
    const repo = opts?.repo
    if (repo === undefined) throw new Unavailable('A GitHub read needs a repo to pick its credential')
    const token = broker === undefined ? null : await broker.tokenFor(repo)
    const env: NodeJS.ProcessEnv = { ...baseEnv, ...opts?.env }
    const maxBuffer = opts?.maxBuffer ?? HUB_GH_MAX_BUFFER
    if (token?.trim()) {
      for (const name of LOGIN_TOKEN_VARS) delete env[name]
      env.GH_TOKEN = token
      return gh.run(args, { ...opts, maxBuffer, env })
    }
    try {
      return await gh.run(args, { ...opts, maxBuffer, env })
    } catch (error) {
      if (signedOut(error)) throw new Unavailable(GH_SIGNED_OUT)
      throw error
    }
  },
})

/** `owner/name` as given, or null when either half is not a plain GitHub name; callers compare it case-insensitively against the allowlist. */
const parseRepo = (owner: string, name: string): string | null => (isName(owner) && isName(name) ? `${owner}/${name}`.toLowerCase() : null)

const routeValue = (params: Params, key: string): string => {
  const value: unknown = params.route?.[key]
  if (typeof value !== 'string' || value === '') throw new BadRequest(`The path needs a ${key}`)
  return value
}


const numberOf = (raw: unknown): number => {
  const parsed = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : Number.NaN
  if (!Number.isInteger(parsed) || parsed <= 0) throw new BadRequest('The number must be a positive integer')
  return parsed
}

type Membership = string | { $in?: string[] | undefined; $nin?: string[] | undefined; $ne?: string | undefined }

const memberMatches = (cond: Membership, has: (value: string) => boolean, any: (values: string[]) => boolean): boolean =>
  typeof cond === 'string' ? has(cond) : (cond.$in === undefined || any(cond.$in)) && (cond.$nin === undefined || !any(cond.$nin)) && (cond.$ne === undefined || !has(cond.$ne))

const isMembership = (value: unknown): value is Membership => typeof value === 'string' || (typeof value === 'object' && value !== null)

/** How `find` reads an issue or a PR: `label` matches names in the record's label list; updatedAt sorts newest first, then number. */
const findOptions = <T extends { labels: Array<{ name: string }> }>(present: (row: T) => T): FindOptions<T> => ({
  present,
  id: 'number',
  defaultLimit: DEFAULT_LIMIT,
  maxLimit: MAX_LIMIT,
  defaultSort: { updatedAt: -1 },
  tieBreak: { number: 1 },
  match: {
    label: (row, condition) => {
      if (!isMembership(condition)) return false
      const hasLabel = (name: string): boolean => row.labels.some((label) => label.name === name)
      return memberMatches(condition, hasLabel, (names) => names.some(hasLabel))
    },
  },
})
const ISSUE_FIND = findOptions<MirrorIssue>((issue) => served(MirrorIssueSchema, issue))
const PULL_FIND = findOptions<MirrorPr>((pr) => served(MirrorPullSchema, pr))

/** Parses a mirror record for serving; a record that does not fit is a 500 that says nothing about its content. */
const served = <T>(schema: ZodType<T>, value: unknown): T => {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new GeneralError('The mirror holds a record the hub cannot serve')
  return parsed.data
}

const queried = <T>(schema: ZodType<T>, query: unknown): T => {
  const parsed = schema.safeParse(query ?? {})
  if (!parsed.success) throw new BadRequest('Invalid query', { issues: parsed.error.issues })
  return parsed.data
}

/** The PR a `pull_request` payload says was closed by a merge (`action: closed`, `pull_request.merged: true`); null for any other payload. */
const mergedPrOf = (repo: string, payload: unknown): { repo: string; number: number; title: string; body: string } | null => {
  if (typeof payload !== 'object' || payload === null) return null
  const { action, pull_request: pr } = payload as { action?: unknown; pull_request?: Record<string, unknown> | null }
  if (action !== 'closed' || typeof pr !== 'object' || pr === null || pr.merged !== true || typeof pr.number !== 'number') return null
  return { repo, number: pr.number, title: typeof pr.title === 'string' ? pr.title : '', body: typeof pr.body === 'string' ? pr.body : '' }
}

/** The PR a `pull_request` payload says was opened (`action: opened`, with its head and base branch names and its body); null for any other payload. */
const openedPrOf = (repo: string, payload: unknown): { repo: string; number: number; headRef: string; baseRef: string; body: string } | null => {
  if (typeof payload !== 'object' || payload === null) return null
  const { action, pull_request: pr } = payload as { action?: unknown; pull_request?: { number?: unknown; head?: { ref?: unknown } | null; base?: { ref?: unknown } | null; body?: unknown } | null }
  if (action !== 'opened' || typeof pr !== 'object' || pr === null || typeof pr.number !== 'number') return null
  const headRef = pr.head?.ref
  const baseRef = pr.base?.ref
  return typeof headRef === 'string' && typeof baseRef === 'string' ? { repo, number: pr.number, headRef, baseRef, body: typeof pr.body === 'string' ? pr.body : '' } : null
}

/** The head branch a `pull_request` payload names, with the PR's URL (built from the repo and number when the payload holds none); undefined when it names no branch. */
const headOf = (repo: string, number: number, payload: unknown): { ref: string; url: string } | undefined => {
  if (typeof payload !== 'object' || payload === null) return undefined
  const { pull_request: pr } = payload as { pull_request?: { head?: { ref?: unknown } | null; html_url?: unknown } | null }
  const ref = pr?.head?.ref
  return typeof ref === 'string' ? { ref, url: typeof pr?.html_url === 'string' ? pr.html_url : `https://github.com/${repo}/pull/${number}` } : undefined
}

/** The suite a `check_suite` payload says completed (`action: completed`, its conclusion, head sha and the PR numbers on that head); null for any other payload. */
const completedSuiteOf = (repo: string, payload: unknown): { repo: string; headSha: string; conclusion: string; pullRequests: number[] } | null => {
  if (typeof payload !== 'object' || payload === null) return null
  const { action, check_suite: suite } = payload as { action?: unknown; check_suite?: { conclusion?: unknown; head_sha?: unknown; pull_requests?: unknown } | null }
  if (action !== 'completed' || typeof suite !== 'object' || suite === null || typeof suite.conclusion !== 'string' || typeof suite.head_sha !== 'string') return null
  const pullRequests = Array.isArray(suite.pull_requests) ? suite.pull_requests.flatMap((p: unknown) => (typeof p === 'object' && p !== null && typeof (p as { number?: unknown }).number === 'number' ? [(p as { number: number }).number] : [])) : []
  return { repo, headSha: suite.head_sha, conclusion: suite.conclusion, pullRequests }
}

/** The commit a delivery says finished a check: a completed `check_run` or `check_suite`, or a `status` that is not `pending`; null for any other payload. */
const checkedCommitOf = (event: string, payload: unknown): string | null => {
  if (!isRecord(payload)) return null
  if (event === 'status') return payload.state === 'pending' ? null : statusShaOf(payload)
  const check = event === 'check_run' ? payload.check_run : event === 'check_suite' ? payload.check_suite : null
  if (payload.action !== 'completed' || !isRecord(check)) return null
  return typeof check.head_sha === 'string' && check.head_sha !== '' ? check.head_sha : null
}

/** Docketship's own PR comments: a `<!-- docketship:` marker, or the note Mark reviewed writes (`merge-pr.ts`). */
const DOCKETSHIP_COMMENT = /<!-- ?docketship:|^Marked reviewed by /

/** The comment an `issue_comment` payload says a person created on an open PR; null for any other action, a bot author, an issue, a closed PR, or a docketship comment. */
const commentedPrOf = (repo: string, payload: unknown): PrComment | null => {
  if (typeof payload !== 'object' || payload === null) return null
  const { action, issue, comment } = payload as { action?: unknown; issue?: Record<string, unknown> | null; comment?: Record<string, unknown> | null }
  if (action !== 'created' || typeof issue !== 'object' || issue === null || typeof comment !== 'object' || comment === null) return null
  if (issue.pull_request === undefined || issue.pull_request === null || issue.state !== 'open' || typeof issue.number !== 'number') return null
  const user = comment.user as { login?: unknown; type?: unknown } | null | undefined
  const { id, body, created_at: createdAt, html_url: url } = comment
  if (user?.type !== 'User' || typeof user.login !== 'string' || typeof id !== 'number' || typeof body !== 'string' || typeof createdAt !== 'string') return null
  if (DOCKETSHIP_COMMENT.test(body)) return null
  return { repo, number: issue.number, commentId: id, login: user.login, body, createdAt, url: typeof url === 'string' ? url : `https://github.com/${repo}/pull/${issue.number}` }
}

/**
 * docketship#306: the reply a `pull_request_review` or `issue_comment` payload says a person wrote: a submitted review of state `commented` on an open PR, or a created comment on an open PR or an open issue.
 * Null for any other action or state, a bot author, a closed subject, or a docketship comment.
 */
const reviewerReplyOf = (repo: string, event: string, payload: unknown): ReviewerReply | null => {
  if (!isRecord(payload)) return null
  const { action } = payload
  if (event === 'pull_request_review') {
    const { review, pull_request: pr } = payload
    if (action !== 'submitted' || !isRecord(review) || !isRecord(pr) || pr.state !== 'open' || typeof pr.number !== 'number') return null
    const user = review.user
    if (typeof review.state !== 'string' || review.state.toLowerCase() !== 'commented') return null
    if (!isRecord(user) || user.type !== 'User' || typeof user.login !== 'string' || typeof review.id !== 'number' || typeof review.submitted_at !== 'string') return null
    const url = typeof review.html_url === 'string' ? review.html_url : `https://github.com/${repo}/pull/${pr.number}`
    return { repo, kind: 'pr-review', number: pr.number, replyId: `review:${review.id}`, login: user.login, createdAt: review.submitted_at, url }
  }
  if (event !== 'issue_comment') return null
  const { issue, comment } = payload
  if (action !== 'created' || !isRecord(issue) || !isRecord(comment) || issue.state !== 'open' || typeof issue.number !== 'number') return null
  const user = comment.user
  if (!isRecord(user) || user.type !== 'User' || typeof user.login !== 'string' || typeof comment.id !== 'number' || typeof comment.body !== 'string' || typeof comment.created_at !== 'string') return null
  if (DOCKETSHIP_COMMENT.test(comment.body)) return null
  const onPr = issue.pull_request !== undefined && issue.pull_request !== null
  const url = typeof comment.html_url === 'string' ? comment.html_url : `https://github.com/${repo}/${onPr ? 'pull' : 'issues'}/${issue.number}`
  return { repo, kind: onPr ? 'pr-comment' : 'issue-comment', number: issue.number, replyId: `comment:${comment.id}`, login: user.login, createdAt: comment.created_at, url }
}

/** The issue an `issues` payload says was closed (`action: closed`); null for any other payload, and for a pull request GitHub reports as an issue. */
const closedIssueOf = (repo: string, payload: unknown): { repo: string; number: number } | null => {
  if (typeof payload !== 'object' || payload === null) return null
  const { action, issue } = payload as { action?: unknown; issue?: Record<string, unknown> | null }
  if (action !== 'closed' || typeof issue !== 'object' || issue === null || typeof issue.number !== 'number' || issue.pull_request !== undefined) return null
  return { repo, number: issue.number }
}

/**
 * #2739: the issue or PR a delivery moved between open and closed, with the state a `blocked` marker's ref now reads: `pull_request` and `issues` deliveries whose action is `closed` (a merged PR is
 * closed) or `reopened`. A pull request GitHub reports as an issue is skipped, since its own `pull_request` delivery carries it.
 */
const refStateOf = (event: string, payload: unknown): { number: number; state: 'open' | 'closed' } | null => {
  if (typeof payload !== 'object' || payload === null) return null
  const { action, pull_request: pr, issue } = payload as { action?: unknown; pull_request?: Record<string, unknown> | null; issue?: Record<string, unknown> | null }
  const state = action === 'closed' ? 'closed' : action === 'reopened' ? 'open' : null
  if (state === null) return null
  const subject = event === 'pull_request' ? pr : event === 'issues' && issue?.pull_request === undefined ? issue : null
  return typeof subject === 'object' && subject !== null && typeof subject.number === 'number' ? { number: subject.number, state } : null
}

/**
 * #3274: the PR a `pull_request` delivery closed, merged or reopened, with the state and base branch a Run step waiting on it reads. A delivery that carries no base leaves `base` undefined, and the held base stays.
 */
const runPrStateOf = (event: string, payload: unknown): { number: number; state: 'open' | 'merged' | 'closed'; base?: string } | null => {
  if (event !== 'pull_request' || typeof payload !== 'object' || payload === null) return null
  const { action, pull_request: pr } = payload as { action?: unknown; pull_request?: { number?: unknown; merged?: unknown; base?: { ref?: unknown } | null } | null }
  if ((action !== 'closed' && action !== 'reopened') || typeof pr !== 'object' || pr === null || typeof pr.number !== 'number') return null
  const base = typeof pr.base?.ref === 'string' ? pr.base.ref : undefined
  return { number: pr.number, state: action === 'reopened' ? 'open' : pr.merged === true ? 'merged' : 'closed', ...(base === undefined ? {} : { base }) }
}

export const createHubGithub = (options: HubGithubOptions): HubGithub => {
  if (options.broker !== undefined && options.broker.kind !== 'app') throw new Error('The hub reads GitHub with an App installation token: pass an `app` token broker')
  const log = options.log ?? (() => undefined)
  const now = options.now ?? Date.now
  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS
  const mirrorStore = createStateStoreMirrorStore({ store: options.store, warn: log })
  const writeStore = options.hubStore === undefined ? mirrorStore : createHubMirrorStore(options.hubStore, log)
  /** #2739, #2765: counts the meta saves that changed a held marker-ref state; `markerRefsVersion()` reads it. */
  let markerRefWrites = 0
  // The change log is the last write of a mirror change; the wake follows it, so the pass the wake starts finds the log entry the rows stamp reads.
  // A meta save that moves a held marker ref bumps `markerRefWrites` before it returns, so the pass a later `appendChange` wakes sees the new gate (a delivery and a backfill both save the meta first).
  const store: typeof writeStore = {
    ...writeStore,
    async saveMeta(repo, meta) {
      const before = await writeStore.loadMeta(repo)
      await writeStore.saveMeta(repo, meta)
      // #3274: a named PR's state moves the same gate, since a story's Run step reads it from the meta.
      if (JSON.stringify([before?.markerRefs ?? null, before?.runPrs ?? null]) !== JSON.stringify([meta.markerRefs ?? null, meta.runPrs ?? null])) markerRefWrites += 1
    },
    async appendChange(change) {
      const cursor = await writeStore.appendChange(change)
      try {
        options.onMirrorChange?.()
      } catch {
        // The live feed's wake is not the mirror's business.
      }
      return cursor
    },
  }
  const mirror = createGithubMirror({ store, log, reduceExt: reduceIssueExt })
  const installation = options.gh === undefined ? undefined : readerGh(options.gh, options.broker, options.baseEnv ?? {})
  /** Per repo: the `resetAt` the last good read's rate-limit cost reported, for a later rate-limited failure. */
  const resetAts = new Map<string, string>()
  const readGraph = options.readGraph ?? fetchGraphAsync
  /** docketship#154: hands the issues a read wrote to `onIssuesRead`; a throw or a rejection is logged and never fails the read. */
  const announceRead = (repo: string, written: readonly MirrorIssue[]): void => {
    if (options.onIssuesRead === undefined || written.length === 0) return
    const reportFailure = (error: unknown): void => options.log?.(`hub github: onIssuesRead for ${repo} failed: ${error instanceof Error ? error.message : String(error)}`)
    try {
      void Promise.resolve(options.onIssuesRead({ repo, issues: written.map((issue) => ({ number: issue.number, body: issue.body, comments: issue.comments.map((comment) => ({ body: comment.body })) })) })).catch(reportFailure)
    } catch (error) {
      reportFailure(error)
    }
  }
  const backfiller: Backfiller | undefined =
    installation === undefined
      ? undefined
      : createBackfiller({
          store,
          pickerMeta: true,
          needsReread: (issue) => lacksAuthorAssociation(issue) || lacksBlockerCount(issue) || lacksSubIssueReason(issue),
          onIssuesWritten: (repo, written) => announceRead(repo, written),
          ...(options.keepClosed === undefined ? {} : { keepClosed: options.keepClosed }),
          source: createGhBackfillSource({
            gh: installation,
            readGraph: async (repo, port) => {
              const read = await readGraph(repo, port)
              if (read.cost.resetAt !== undefined) resetAts.set(repo, read.cost.resetAt)
              return read
            },
            ...(options.readWork === undefined ? {} : { readWork: options.readWork }),
            ...(options.readIssue === undefined ? {} : { readIssue: options.readIssue }),
          }),
          log,
        })

  let writes = 0
  const readIssue = options.readIssue ?? fetchIssueAsync
  const readPr = options.readPr ?? fetchPrWork
  /** One issue read alone and written to the mirror: replaced, added, or removed when GitHub no longer has it. */
  const readIssueBack = async (repo: string, number: number, gh: Pick<GitHubPort, 'run'>): Promise<void> => {
    const read = await readIssue(repo, number, gh)
    if (read.kind === 'pull-request') return
    // docketship#5291: the read uses only the held copy of this issue, so the repo's other issues stay unparsed.
    const held = await store.loadIssue(repo, number)
    const existed = held !== null
    const next = read.kind === 'issue' ? graphIssueToMirror(read.issue) : null
    // #2473: a read older than the copy the mirror holds (a delivery wrote it after GitHub answered) leaves the held copy.
    if (next !== null && heldIsNewer(held ?? undefined, next)) return
    const changed = next === null ? [] : [number]
    const removed = next === null && existed ? [number] : []
    await store.saveIssues(repo, next === null ? [] : [next], changed, removed)
    await store.appendChange({ repo, kind: 'issues', numbers: changed, removed })
    writes += 1
    if (next !== null) announceRead(repo, [next])
  }
  /** One PR read alone (the bridge's `fetchPrWork`, over the mirror's copy of that PR) and written to the mirror; a PR no longer open leaves it. */
  const readPrBack = async (repo: string, number: number, gh: Pick<GitHubPort, 'run'>): Promise<void> => {
    const meta = (await store.loadMeta(repo)) ?? { repo, defaultBranch: null, etag: null }
    // docketship#4935: the read uses only the held copy of this PR, so the repo's other PRs stay unparsed.
    const held = await store.loadPr(repo, number)
    const next = await readPr(repo, workFromMirror(meta, held === null ? [] : [held]), number, gh)
    const found = next.work.prs.find((pr) => pr.number === number)
    const changed = found === undefined ? [] : [number]
    const removed = found === undefined && held !== null ? [number] : []
    await store.savePrs(repo, found === undefined ? [] : [openPrToMirror(found)], changed, removed)
    await store.appendChange({ repo, kind: 'prs', numbers: changed, removed })
    writes += 1
  }
  /**
   * docketship#431: the branch a push delivery moved, read alone (one GraphQL call) and merged into the meta's `pushedBranches`, so the branch row appears at the push and not at the next backfill. A deleted branch, one GitHub no longer
   * lists, and one it cannot compare leave the list; the default branch is never read. Returns whether the list changed; a repo with no work read yet (no default branch held) changes nothing, since a backfill reads every branch.
   */
  const readPushedBranchBack = async (repo: string, push: { branch: string; deleted: boolean }, gh: Pick<GitHubPort, 'run'>): Promise<boolean> => {
    const meta = await store.loadMeta(repo)
    if (meta === null || meta.defaultBranch === null || push.branch === meta.defaultBranch) return false
    const held: PushedBranch[] = workFromMirror(meta, []).work.pushedBranches ?? []
    const read = push.deleted ? null : await fetchPushedBranch(repo, meta.defaultBranch, push.branch, gh)
    const next = [...held.filter((branch) => branch.name !== push.branch), ...(read === null ? [] : [read])]
    if (JSON.stringify(next) === JSON.stringify(held)) return false
    await store.saveMeta(repo, { ...meta, ext: { ...meta.ext, pushedBranches: next } })
    await store.appendChange({ repo, kind: 'meta', numbers: [], removed: [] })
    writes += 1
    return true
  }
  /** Each repo's override file (lowercase key), as the last read or the stored copy holds it. */
  const repoFiles = new Map<string, RepoFileHeld>()
  /** One conditional read of the repo's file through the App token, stored beside the mirror. A failed read keeps the earlier file and logs; it never fails the backfill. */
  const readFile = async (repo: string, fresh = false): Promise<void> => {
    if (installation === undefined) return
    const lower = repo.toLowerCase()
    const earlier = repoFiles.get(lower) ?? null
    try {
      // A fresh read skips the ten-minute rest after a 404, and revalidates a held file by its ETag.
      const held = await readRepoFile(repo, fresh && earlier?.etag === null ? null : earlier, installation, now())
      if (held.invalid !== undefined && held.invalid !== earlier?.invalid) log(`[policy] ${held.invalid}; ignoring it`)
      repoFiles.set(lower, held)
      await options.store.putRecords(fileKey(lower), { file: held })
      options.onRepoFile?.(repo, held.policy)
    } catch (error) {
      log(`[policy] ${repo}: ${REPO_FILE_PATH} read failed, keeping its earlier policy: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  /** docketship#4794: each repo's feature map (lowercase key). `features` keeps its object while the names do not move, so the issue facts built from it stay. */
  const featureMaps = new Map<string, { record: FeatureMapRecord; features: ReadonlySet<string> | undefined }>()
  const featureStates = new Map<string, string>()
  const holdFeatureMap = (lower: string, record: FeatureMapRecord): void => {
    const state = record.names === null ? undefined : JSON.stringify(record.names)
    if (state === featureStates.get(lower)) {
      featureMaps.set(lower, { record, features: featureMaps.get(lower)?.features })
      return
    }
    featureMaps.set(lower, { record, features: record.names === null ? undefined : new Set(record.names) })
    if (state === undefined) featureStates.delete(lower)
    else featureStates.set(lower, state)
    writes += 1
  }
  /** One conditional read of the repo's feature map through the App token, stored beside the repo file. A failed read keeps the earlier map and logs; it never fails the backfill. */
  const readFeatures = async (repo: string): Promise<void> => {
    if (installation === undefined) return
    const lower = repo.toLowerCase()
    // reqts/approvals-policy.md: the repo file's `journeys.features_dir` names the map directory, so the file is read (`readFile`) before the map. A file with no `journeys` leaves the inherited value in force.
    const journeys = journeysOf(repoFiles.get(lower)?.policy?.journeys) ?? options.journeys?.(repo)
    try {
      const record = await readFeatureMap(repo, featureMaps.get(lower)?.record ?? null, installation, now(), journeys)
      holdFeatureMap(lower, record)
      await options.store.putRecords(fileKey(lower), { features: record })
    } catch (error) {
      log(`[journeys] ${repo}: the ${featureMapPathOf(repo, journeys)} read failed, keeping its earlier feature map: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  /** Lowercase key to the allowlist's spelling; the mirror is written and read under the spelling, the lowercase only compares. */
  const listed = (): Map<string, string> => new Map((typeof options.repos === 'function' ? options.repos() : options.repos).map((repo) => [repo.toLowerCase(), repo]))
  const canonicalOf = (repo: string): string | undefined => listed().get(repo.toLowerCase())
  /** The allowlist without the repos switched off in Settings: the repos whose reads count toward the problem and the github health. */
  const active = (): string[] => { const off = new Set((options.disabledRepos?.() ?? []).map((r) => r.toLowerCase())); return [...listed().values()].filter((repo) => !off.has(repo.toLowerCase())) }

  /** The allowlist's spelling of a route's repo, checked for shape and for the allowlist, before anything reads the mirror. */
  const repoOf = (params: Params): string => {
    const repo = parseRepo(routeValue(params, 'owner'), routeValue(params, 'name'))
    if (repo === null) throw new BadRequest('The owner and name must be plain GitHub names')
    const canonical = canonicalOf(repo)
    if (canonical === undefined) throw new NotFound('No such repo')
    return canonical
  }

  /** Per repo: the time and outcome of the last read. Every caller inside the window shares it; a read that found no token is not remembered. */
  const reads = new Map<string, { at: number; done: Promise<BackfillRead> }>()
  type BackfillRead = Awaited<ReturnType<Backfiller['backfill']>>
  const NO_READ: BackfillRead = { issues: false, prs: false }
  /** Per repo: the message and time of its last failed read. A good backfill clears the repo. */
  const failures = new Map<string, { message: string; at: number }>()
  /** docketship#2362: per repo, when the last backfill succeeded and when the current run of failures began. */
  const lastGood = new Map<string, number>()
  const failingSince = new Map<string, number>()
  /** An error as one line: its first line, with a count when that line repeats (the bridge's `oneLine`, src/sync/synced-reader/holding.ts). */
  const oneLine = (error: string): string => {
    const lines = error.split('\n').map((l) => l.trim()).filter((l) => l !== '')
    const first = lines[0] ?? ''
    const times = lines.filter((l) => l === first).length
    return times > 1 ? `${first} (${times} times)` : first
  }
  const RATE_LIMITED = /rate.?limit/i
  /**
   * The one problem the failures add up to, as the bridge's `githubProblemFrom` picks it: the first repo (in allowlist order, which is the registry's) that cannot be read at all
   * outranks the first one that is rate limited. A repo that left the allowlist is dropped. The reader reports no reset time on a failed read, so a rate-limited repo carries the `resetAt`
   * of its last good read, or the time of the failure when it had none.
   */
  const problem = (): SourceProblem | null => {
    const repos = active()
    for (const name of [...failures.keys()]) if (!listed().has(name.toLowerCase())) failures.delete(name)
    const failed = repos.flatMap((repo) => { const f = failures.get(repo); return f === undefined ? [] : [{ repo, ...f }] })
    const unreadable = failed.find((f) => !RATE_LIMITED.test(f.message))
    if (unreadable !== undefined) return { kind: 'repo-unreadable', repo: unreadable.repo, tracker: `github ${unreadable.repo}`, message: unreadable.message }
    const limited = failed[0]
    return limited === undefined ? null : { kind: 'rate-limited', resetAt: resetAts.get(limited.repo) ?? new Date(limited.at).toISOString() }
  }
  /** The failed repos still on the allowlist, split as the bridge splits them: a rate-limited read lags, any other failed read leaves the repo unreadable. */
  const failedRepos = (): Array<{ repo: string; message: string; limited: boolean }> => {
    const repos = active()
    return repos.flatMap((repo) => { const f = failures.get(repo); return f === undefined ? [] : [{ repo: repo.toLowerCase(), message: f.message, limited: RATE_LIMITED.test(f.message) }] })
  }
  const report = (): void => {
    const failing = problem()
    // The hub writes `degraded`, never `down`: no hub code holds anything on a down github, so `health.down` would only add a generic "Down: GitHub" toast beside the specific repo-unreadable or rate-limited banner.
    // A repo no installation covers (the checks route still answers that) is named in the problem but leaves github up.
    const blocking = active().find((repo) => { const f = failures.get(repo); return f !== undefined && !uncovered(f.message) })
    const failure = blocking === undefined ? undefined : failures.get(blocking)
    if (failing === null || blocking === undefined || failure === undefined) options.health?.set('github', 'up')
    else if (RATE_LIMITED.test(failure.message) && failing.kind === 'rate-limited') options.health?.set('github', 'degraded', `rate limited until ${failing.resetAt}`)
    else options.health?.set('github', 'degraded', `${blocking}: ${failure.message}`)
  }
  const fail = (repo: string, error: unknown): void => {
    failures.set(repo, { message: error instanceof Error ? error.message : String(error), at: now() })
    if (!failingSince.has(repo)) failingSince.set(repo, now())
    report()
  }
  /** One forced read of GitHub for `repo`, at most once per cooldown window; inside the window it reads nothing. */
  const refresh = async (repo: string, options: { whole?: boolean; since?: string } = {}): Promise<BackfillRead> => {
    if (backfiller === undefined) {
      fail(repo, new Unavailable('This hub has no GitHub reader configured'))
      return NO_READ
    }
    const at = now()
    const held = reads.get(repo)
    if (held !== undefined && at - held.at < cooldownMs) return NO_READ
    const done = backfiller.backfill(repo, { force: true, ...(options.whole === true ? { whole: true } : {}), ...(options.since === undefined ? {} : { since: options.since }) }).then(async (read) => {
      // The map's directory comes from the repo file, so the file is read first.
      await readFile(repo)
      await readFeatures(repo)
      return read
    })
    reads.set(repo, { at, done })
    try {
      const read = await done
      failures.delete(repo)
      failingSince.delete(repo)
      lastGood.set(repo, now())
      report()
      return read
    } catch (error) {
      if (error instanceof Unavailable) reads.delete(repo)
      fail(repo, error)
      throw error
    } finally {
      writes += 1
    }
  }

  /** The held record, or one cooldown-bounded read and a second look. */
  const withGapRead = async <T>(repo: string, load: () => Promise<T | undefined>): Promise<T> => {
    const held = await load()
    if (held !== undefined) return held
    if (backfiller === undefined) {
      const error = new Unavailable('The record is not in the mirror and this hub has no GitHub reader configured')
      fail(repo, error)
      throw error
    }
    const inflight = reads.get(repo)
    if (inflight !== undefined && now() - inflight.at < cooldownMs) await inflight.done.catch(() => NO_READ)
    else await refresh(repo)
    const filled = await load()
    if (filled === undefined) throw new NotFound('The record is not in the mirror or on GitHub')
    return filled
  }

  const issueOf = (repo: string, number: number): Promise<MirrorIssue> => withGapRead(repo, async () => (await mirror.issue(repo, number)) ?? undefined)
  const prOf = (repo: string, number: number): Promise<MirrorPr> => withGapRead(repo, async () => (await store.loadPr(repo, number)) ?? undefined)

  const issues = {
    async find(params: Params) {
      const repo = repoOf(params)
      const query = queried(IssuesQuerySchema, params.query)
      return findPage(await mirror.issues(repo), query, ISSUE_FIND)
    },
    async get(id: unknown, params: Params) {
      return served(MirrorIssueSchema, await issueOf(repoOf(params), numberOf(id)))
    },
  }
  const pulls = {
    async find(params: Params) {
      const repo = repoOf(params)
      const query = queried(PullsQuerySchema, params.query)
      return findPage(await mirror.prs(repo), query, PULL_FIND)
    },
    async get(id: unknown, params: Params) {
      return served(MirrorPullSchema, await prOf(repoOf(params), numberOf(id)))
    },
  }
  const checksOf =
    options.readChecks ??
    (installation === undefined
      ? undefined
      : async (repo: string, sha: string) => {
          const [runs, statuses] = await Promise.all([readCheckRuns(installation, repo, sha), readCommitStatuses(installation, repo, sha)])
          return { runs, statuses }
        })
  /** `GET /api/repos/{owner}/{name}/pulls/{number}/checks`: the mirror names the PR's head sha and aggregate state; the runs and the commit statuses come from one read each of that head on the App installation token. */
  const pullChecks = {
    async find(params: Params) {
      const repo = repoOf(params)
      const pr = await prOf(repo, numberOf(routeValue(params, 'number')))
      if (checksOf === undefined) throw new Unavailable(NO_INSTALLATION)
      let head: { runs: CheckRun[]; statuses: CommitStatus[] }
      try {
        head = await checksOf(repo, pr.headSha)
      } catch (error) {
        throw new Unavailable(`The hub could not read the checks of ${repo}#${pr.number}: ${oneLine(error instanceof Error ? error.message : String(error))}`)
      }
      return served(PullChecksSchema, { number: pr.number, headSha: pr.headSha, state: pr.checks, runs: head.runs, statuses: head.statuses })
    },
  }
  /** `POST /api/repos/{owner}/{name}:token`: the broker's installation token for an allowlisted repo; 503 with no App broker or a blank token. */
  const repoService = {
    /** Feathers' Express layer treats an object with no standard method as middleware, so this service carries one; `methods: ['token']` keeps it unreachable over HTTP. */
    async find(): Promise<never> {
      throw new MethodNotAllowed('/api/repos/{owner}/{name} declares only the "token" method')
    },
    async token(_data: unknown, params: Params) {
      const name = repoOf(params)
      // #5156: no App covers any repo on this hub; the same words as an uninstalled repo send the thread to DOCKETSHIP_GH_NO_APP=1.
      if (options.broker?.scopedTokenFor === undefined) throw new Unavailable(NO_INSTALLATION)
      const scoped = await options.broker.scopedTokenFor(name).catch(() => {
        throw new Unavailable(TOKEN_MINT_FAILED)
      })
      if (!scoped?.token.trim()) throw new Unavailable(NO_INSTALLATION)
      const expiresAt = new Date(scoped.expiresAt).toISOString()
      log(`repos token: ${name} ${scoped.cached ? 'cached' : 'minted'} expiresAt ${expiresAt}`)
      return { token: scoped.token, expiresAt }
    },
  }

  const hubStore = options.hubStore
  let storeSnapshotCommits = 0
  hubStore?.onCommit((commit) => { if (commit.kinds.includes('issues') || commit.kinds.includes('prs')) storeSnapshotCommits += 1 })
  const fromStore = hubStore !== undefined
  // The records are the mirror's own, stored as the mirror saved them (`data` is the record), so they read back as the mirror's types.
  const stored = <T>(kind: 'issues' | 'prs', repo: string): T[] => (hubStore?.listRepo(kind, storeRepo(repo)) ?? []).map((row) => row.data as T)
  // docketship#3327: per stored repo and table, a count that moves with each store write to that repo's issues or PRs. The store's seq index hands out only the items written since the last call.
  const storeCursors = { issues: 0, prs: 0 }
  const storeMoves = { issues: new Map<string, number>(), prs: new Map<string, number>() }
  // docketship#3379, #4957: per stored repo, the count each issue or PR number last moved at, so a read after a write to one of them reads that record alone.
  const itemMoves = { issues: new Map<string, Map<number, number>>(), prs: new Map<string, Map<number, number>>() }
  let storeMoveCount = 0
  const advanceStore = (kind: 'issues' | 'prs'): void => {
    if (hubStore === undefined) return
    for (;;) {
      const page = hubStore.changedSince(kind, storeCursors[kind], 500)
      for (const item of page.items) {
        const at = item.key.lastIndexOf('#')
        const key = item.key.slice(0, at)
        const move = ++storeMoveCount
        storeMoves[kind].set(key, move)
        const numbers = itemMoves[kind].get(key) ?? new Map<number, number>()
        itemMoves[kind].set(key, numbers)
        numbers.set(Number(item.key.slice(at + 1)), move)
      }
      storeCursors[kind] = page.cursor
      if (!page.more) return
    }
  }
  const movedSince = (kind: 'issues' | 'prs', repo: string, version: number): number[] => {
    const moved: number[] = []
    for (const [number, move] of itemMoves[kind].get(storeRepo(repo)) ?? []) if (move > version) moved.push(number)
    return moved.sort((a, b) => a - b)
  }
  const issuesMovedSince = (repo: string, version: number): number[] => movedSince('issues', repo, version)
  const prsMovedSince = (repo: string, version: number): number[] => movedSince('prs', repo, version)
  const heldIssue = (repo: string, number: number): MirrorIssue | undefined => hubStore?.repoItem('issues', storeRepo(repo), number)?.data as MirrorIssue | undefined
  const storedPr = (repo: string, number: number): MirrorPr | undefined => hubStore?.repoItem('prs', storeRepo(repo), number)?.data as MirrorPr | undefined
  const storedVersions = (repo: string): { issues: number; prs: number } => {
    advanceStore('issues')
    advanceStore('prs')
    const key = storeRepo(repo)
    return { issues: storeMoves.issues.get(key) ?? 0, prs: storeMoves.prs.get(key) ?? 0 }
  }
  /**
   * #2739: a delivery that closes (or reopens) a PR or an issue moves the state every held marker ref names, in every repo's meta: a story in another repo, or one whose blocker is a PR (the mirror holds issues, not
   * closed PRs), reads that state from `MirrorMeta.markerRefs`, which only a backfill wrote. Each repo whose meta holds the ref under another state takes the delivery's state. A ref a meta does not hold yet is
   * left to the backfill that resolves it, which reads the live state. The meta is saved before the mirror ingests, so a derive pass that the ingest wakes reads the new state.
   */
  const moveMarkerRefs = async (repo: string, event: string, state: unknown): Promise<void> => {
    const moved = refStateOf(event, state)
    if (moved === null) return
    const key = `${repo.toLowerCase()}#${moved.number}`
    let changed = false
    for (const name of listed().values()) {
      const meta = await store.loadMeta(name)
      if (meta?.markerRefs === undefined || !(key in meta.markerRefs) || meta.markerRefs[key] === moved.state) continue
      await store.saveMeta(name, { ...meta, markerRefs: { ...meta.markerRefs, [key]: moved.state } })
      changed = true
    }
    if (changed) writes += 1
  }
  /**
   * #3274: a delivery that merges, closes or reopens a PR moves the state and base every held Run-step PR names, in every repo's meta: a PR the story does not close is held in no story's own PR list, so only
   * `MirrorMeta.runPrs` carries its state. A PR a meta does not hold is left to the backfill that resolves it. The meta is saved before the mirror ingests, so the derive pass the ingest wakes reads the new state.
   */
  const moveRunPrs = async (repo: string, event: string, state: unknown): Promise<void> => {
    const moved = runPrStateOf(event, state)
    if (moved === null) return
    const key = `${repo.toLowerCase()}#${moved.number}`
    let changed = false
    for (const name of listed().values()) {
      const meta = await store.loadMeta(name)
      const held = meta?.runPrs?.[key]
      if (meta?.runPrs === undefined || held === undefined) continue
      const next = { state: moved.state, base: moved.base ?? held?.base ?? '' }
      if (held !== null && held.state === next.state && held.base === next.base) continue
      await store.saveMeta(name, { ...meta, runPrs: { ...meta.runPrs, [key]: next } })
      changed = true
    }
    if (changed) writes += 1
  }
  /**
   * One relay delivery applied to the mirror; `applyDelivery` queues it behind the repo's earlier deliveries. A delivery that needs a gap read answers with that read as a
   * function, so the queue moves on once the delivery is applied and the read (which can take a minute) runs outside it; the backfill keeps what deliveries write meanwhile.
   */
  const applyDeliveryNow = async (frame: unknown): Promise<DeliveryOutcome | (() => Promise<DeliveryOutcome>)> => {
    const none: DeliveryOutcome = { applied: false, backfilled: false }
    let json: unknown = frame
    if (typeof frame === 'string') {
      try {
        json = JSON.parse(frame)
      } catch {
        return none
      }
    }
    const parsed = FrameSchema.safeParse(json)
    if (!parsed.success) {
      logOnce('frame', 'hub github: a relay frame is not a delivery frame (id, repo) and was dropped')
      return none
    }
    if (parsed.data.type !== 'delivery') return none
    const { id, event, state } = parsed.data
    const [owner, name, ...rest] = parsed.data.repo.split('/')
    const repo = owner === undefined || name === undefined || rest.length > 0 ? null : parseRepo(owner, name)
    const canonical = repo === null ? undefined : canonicalOf(repo)
    if (canonical === undefined || event === undefined) return none
    if (state === undefined) {
      // A relay deployed before it captured this event's patch sends none (the relay deploys by hand: `pnpm relay:deploy`). An edge delivery names no issue without it, so one whole read puts the edge back.
      if (!EDGE_EVENTS.has(event)) return none
      logOnce(event, `hub github: ${event} delivery ${id} for ${canonical} carries no state patch, so the mirror reads the repo whole; the deployed relay may predate this event's capture`)
      return async () => {
        const read = await refresh(canonical, { whole: true })
        return { applied: false, backfilled: read.issues || read.prs }
      }
    }
    // docketship#431: a push to a branch reads that branch alone, and the next rows read holds its row. It touches no issue or PR, so nothing below applies to it.
    const pushed = event === 'push' && installation !== undefined ? PushStateSchema.safeParse(state) : null
    if (pushed?.success === true && pushed.data.ref.startsWith('refs/heads/') && pushed.data.ref !== 'refs/heads/') {
      const push = { branch: pushed.data.ref.slice('refs/heads/'.length), deleted: pushed.data.deleted === true }
      try {
        const changed = await readPushedBranchBack(canonical, push, installation as Pick<GitHubPort, 'run'>)
        return { applied: changed, backfilled: changed }
      } catch (error) {
        options.log?.(`hub github: reading the pushed branch ${push.branch} of ${canonical} failed: ${error instanceof Error ? error.message : String(error)}`)
        return none
      }
    }
    try {
      await moveMarkerRefs(canonical, event, state)
    } catch (error) {
      options.log?.(`hub github: moving the marker refs of ${canonical} after a ${event} delivery failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      await moveRunPrs(canonical, event, state)
    } catch (error) {
      options.log?.(`hub github: moving the run PRs of ${canonical} after a ${event} delivery failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    // #2983: the issue this delivery changes, and the time its blockers were last read, taken before the reducer moves `updatedAt` to the payload's.
    const delivered = installation === undefined ? null : deliveryIssueOf(event, state)
    const heldBefore = delivered === null ? null : await mirror.issue(canonical, delivered.number)
    const result = await mirror.ingest({ id, repo: canonical, event, payload: state })
    writes += 1
    if (options.onDeliveredText !== undefined && (event === 'issues' || event === 'pull_request' || event === 'issue_comment' || event === 'pull_request_review_comment' || event === 'pull_request_review')) {
      try {
        void Promise.resolve(options.onDeliveredText({ repo: canonical, event, state })).catch((error: unknown) => options.log?.(`hub github: onDeliveredText for ${canonical} ${event} failed: ${error instanceof Error ? error.message : String(error)}`))
      } catch (error) {
        options.log?.(`hub github: onDeliveredText for ${canonical} ${event} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const checkedSha = options.onCommitChecked === undefined ? null : checkedCommitOf(event, state)
    if (checkedSha !== null) {
      try {
        options.onCommitChecked?.({ repo: canonical, sha: checkedSha })
      } catch (error) {
        options.log?.(`hub github: onCommitChecked for ${canonical}@${checkedSha} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const merged = options.onMerged === undefined || event !== 'pull_request' ? null : mergedPrOf(canonical, state)
    if (merged !== null) {
      try {
        void Promise.resolve(options.onMerged?.(merged)).catch((error: unknown) => options.log?.(`hub github: onMerged for ${canonical}#${merged.number} failed: ${error instanceof Error ? error.message : String(error)}`))
      } catch (error) {
        options.log?.(`hub github: onMerged for ${canonical}#${merged.number} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const closedRef = options.onPrClosed === undefined || event !== 'pull_request' ? null : refStateOf(event, state)
    if (closedRef?.state === 'closed') {
      const head = headOf(canonical, closedRef.number, state)
      const closedPr = { repo: canonical, number: closedRef.number, merged: runPrStateOf(event, state)?.state === 'merged', ...(head === undefined ? {} : { head }) }
      try {
        void Promise.resolve(options.onPrClosed?.(closedPr)).catch((error: unknown) => options.log?.(`hub github: onPrClosed for ${canonical}#${closedPr.number} failed: ${error instanceof Error ? error.message : String(error)}`))
      } catch (error) {
        options.log?.(`hub github: onPrClosed for ${canonical}#${closedPr.number} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const openedPr = options.onPrOpened === undefined || event !== 'pull_request' ? null : openedPrOf(canonical, state)
    if (openedPr !== null) {
      try {
        void Promise.resolve(options.onPrOpened?.(openedPr)).catch((error: unknown) => options.log?.(`hub github: onPrOpened for ${canonical}#${openedPr.number} failed: ${error instanceof Error ? error.message : String(error)}`))
      } catch (error) {
        options.log?.(`hub github: onPrOpened for ${canonical}#${openedPr.number} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const prComment = options.onPrComment === undefined || event !== 'issue_comment' ? null : commentedPrOf(canonical, state)
    if (prComment !== null) {
      try {
        void Promise.resolve(options.onPrComment?.(prComment)).catch((error: unknown) => options.log?.(`hub github: onPrComment for ${canonical}#${prComment.number} failed: ${error instanceof Error ? error.message : String(error)}`))
      } catch (error) {
        options.log?.(`hub github: onPrComment for ${canonical}#${prComment.number} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const reviewerReply = options.onReviewerReply === undefined ? null : reviewerReplyOf(canonical, event, state)
    if (reviewerReply !== null) {
      try {
        void Promise.resolve(options.onReviewerReply?.(reviewerReply)).catch((error: unknown) => options.log?.(`hub github: onReviewerReply for ${canonical}#${reviewerReply.number} failed: ${error instanceof Error ? error.message : String(error)}`))
      } catch (error) {
        options.log?.(`hub github: onReviewerReply for ${canonical}#${reviewerReply.number} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const finishedSuite = options.onCheckSuiteCompleted === undefined || event !== 'check_suite' ? null : completedSuiteOf(canonical, state)
    if (finishedSuite !== null) {
      try {
        void Promise.resolve(options.onCheckSuiteCompleted?.(finishedSuite)).catch((error: unknown) => options.log?.(`hub github: onCheckSuiteCompleted for ${canonical}@${finishedSuite.headSha} failed: ${error instanceof Error ? error.message : String(error)}`))
      } catch (error) {
        options.log?.(`hub github: onCheckSuiteCompleted for ${canonical}@${finishedSuite.headSha} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const closedIssue = options.onIssueClosed === undefined || event !== 'issues' ? null : closedIssueOf(canonical, state)
    if (closedIssue !== null) {
      try {
        void Promise.resolve(options.onIssueClosed?.(closedIssue)).catch((error: unknown) => options.log?.(`hub github: onIssueClosed for ${canonical}#${closedIssue.number} failed: ${error instanceof Error ? error.message : String(error)}`))
      } catch (error) {
        options.log?.(`hub github: onIssueClosed for ${canonical}#${closedIssue.number} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // An edge delivery the mirror could not apply from its payload (an end of the edge it does not hold) reads the named issue alone, so the edge arrives with the delivery and does not wait for a repo read that the read window may skip.
    const edgeIssue = !result.applied && result.needsBackfill && installation !== undefined ? edgeIssueOf(canonical, event, state) : null
    if (edgeIssue !== null) {
      try {
        await readIssueBack(canonical, edgeIssue, installation as Pick<GitHubPort, 'run'>)
        return { applied: true, backfilled: true }
      } catch (error) {
        options.log?.(`hub github: reading ${canonical}#${edgeIssue} after a ${event} delivery failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // docketship#4552: a check delivery that cannot settle the PR's checks alone (a finished run that did not fail, or a cancelled one) names the PR it held, and one read of that PR counts every run. It
    // skips the repo read cooldown on purpose: the last events of a run land seconds apart, and a read dropped for the window would leave a green PR held `pending`. A failed read falls through to the repo read.
    const checkedPrs = installation !== undefined && result.applied && result.needsBackfill && result.change?.kind === 'prs' && (event === 'check_run' || event === 'check_suite') ? result.change.numbers : []
    if (checkedPrs.length > 0) {
      try {
        for (const number of checkedPrs) await readPrBack(canonical, number, installation as Pick<GitHubPort, 'run'>)
        return { applied: true, backfilled: true }
      } catch (error) {
        options.log?.(`hub github: reading ${canonical}#${checkedPrs.join(', #')} after a ${event} delivery failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // #2983: an `issues` or `issue_comment` payload carries no blockers, so the reducer keeps the held `blockedBy` and takes the payload's `updated_at`. A relationship GitHub added since the last read then
    // never shows: a cursor read lists the issue at the time the mirror holds and skips it. One issue read puts the blockers back. A held copy at or after the payload's time came from a read after this
    // change (the echo of the hub's own write), so it needs none. A failed read leaves the delivery applied.
    if (delivered !== null && result.applied && !result.needsBackfill && result.change !== null && installation !== undefined && heldBefore !== null && !(Date.parse(heldBefore.updatedAt) >= Date.parse(delivered.updatedAt))) {
      try {
        await readIssueBack(canonical, delivered.number, installation as Pick<GitHubPort, 'run'>)
        return { applied: true, backfilled: true }
      } catch (error) {
        options.log?.(`hub github: reading ${canonical}#${delivered.number} for its blockers after a ${event} delivery failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // #4559: a success status on a PR the mirror holds pending changes nothing the payload can settle, so the PR the status names (by head SHA) is read alone; a repo read would list every PR for one.
    const statusSha = event === 'status' && result.applied && result.needsBackfill && installation !== undefined ? statusShaOf(state) : null
    if (statusSha !== null) {
      const statusPr = await store.loadPrByHead(canonical, statusSha)
      if (statusPr !== null) {
        try {
          await readPrBack(canonical, statusPr.number, installation as Pick<GitHubPort, 'run'>)
          return { applied: true, backfilled: true }
        } catch (error) {
          options.log?.(`hub github: reading ${canonical}#${statusPr.number} after a status delivery failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    if (!result.needsBackfill || backfiller === undefined) return { applied: result.applied, backfilled: false }
    // #2632: the gap read starts at the newest `updatedAt` the mirror held before this delivery, so what the gap lost is listed; the delivery's own issue is left out of the cursor.
    const touched = new Set(result.change?.numbers ?? [])
    // docketship#5291: the mirror store answers it from its index of `updatedAt` times, so no stored issue is parsed for it.
    const cursor = await store.newestIssueUpdate(canonical, touched)
    return async () => {
      const read = await refresh(canonical, cursor === undefined ? {} : { since: cursor })
      return { applied: result.applied, backfilled: read.issues || read.prs }
    }
  }
  /** Names already logged, so a repeating drop writes one line. */
  const logged = new Set<string>()
  const logOnce = (key: string, line: string): void => {
    if (logged.has(key)) return
    logged.add(key)
    log(line)
  }
  /** Each repo's delivery queue: the promise of its newest delivery, settled either way. */
  const deliveryChains = new Map<string, Promise<void>>()

  return {
    mirror,
    snapshotRead: fromStore
      ? { issues: async (repo) => stored<MirrorIssue>('issues', repo), prs: async (repo) => stored<MirrorPr>('prs', repo), versions: storedVersions, issuesMovedSince, issue: heldIssue, prsMovedSince, pr: storedPr }
      : { issues: (repo) => mirror.issues(repo), prs: (repo) => mirror.prs(repo) },
    repos: () => [...listed().values()],
    repoFile: (repo) => repoFiles.get(repo.toLowerCase())?.policy ?? null,
    async loadRepoFiles() {
      for (const repo of listed().values()) {
        const lower = repo.toLowerCase()
        if (repoFiles.has(lower) && featureMaps.has(lower)) continue
        try {
          const stored = await options.store.getRecords(fileKey(lower), ['file', 'features'])
          const parsed = StoredFileSchema.safeParse(stored.file)
          if (parsed.success && !repoFiles.has(lower)) { repoFiles.set(lower, parsed.data); options.onRepoFile?.(repo, parsed.data.policy) }
          const map = FeatureMapRecordSchema.safeParse(stored.features)
          if (map.success && !featureMaps.has(lower)) holdFeatureMap(lower, map.data)
        } catch (error) {
          log(`[policy] ${repo}: the stored ${REPO_FILE_PATH} could not be read, starting without it: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    },
    knownFeatures: (repo) => featureMaps.get(repo.toLowerCase())?.features,
    featureMapStates: () => new Map(featureStates),
    version: () => writes,
    markerRefsVersion: () => markerRefWrites,
    snapshotVersion: () => writes + storeSnapshotCommits,
    services: { 'repos/:owner/:name/issues': issues, 'repos/:owner/:name/pulls': pulls, 'repos/:owner/:name/pulls/:number/checks': pullChecks, 'repos/:owner/:name': repoService },
    // A switch in Settings changes the problem with no read behind it, so each look re-reports the github health first.
    problem: () => { report(); return problem() },
    readHealth: (repo) => {
      const name = canonicalOf(repo) ?? repo
      const failure = failures.get(name)
      return {
        readAt: lastGood.get(name) ?? null,
        failing: failure === undefined ? null : { message: oneLine(failure.message), since: failingSince.get(name) ?? failure.at, rateLimited: RATE_LIMITED.test(failure.message), resetAt: resetAts.get(name) ?? null },
      }
    },
    laggingRepos: () => new Set(failedRepos().filter((f) => f.limited).map((f) => f.repo)),
    unreadableRepos: () => new Map(failedRepos().filter((f) => !f.limited).map((f) => [f.repo, oneLine(f.message)])),
    readGh: installation,
    async readRepoFile(repo) {
      const canonical = canonicalOf(repo)
      if (canonical === undefined) return null
      await readFile(canonical, true)
      return repoFiles.get(canonical.toLowerCase())?.policy ?? null
    },
    async readBack(repo, targets) {
      const canonical = canonicalOf(repo)
      if (canonical === undefined) return { failed: [`${repo} is not a repo this hub serves`] }
      if (installation === undefined) return { failed: [`the hub has no GitHub reader for ${canonical}`] }
      const failed: string[] = []
      const seen = new Set<string>()
      for (const target of targets) {
        const id = `${target.kind}#${target.number}`
        if (seen.has(id)) continue
        seen.add(id)
        try {
          if (target.kind === 'issue') await readIssueBack(canonical, target.number, installation)
          else await readPrBack(canonical, target.number, installation)
        } catch (error) {
          failed.push(`${canonical} ${id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return { failed }
    },
    refreshRepo: (repo, options) => {
      const canonical = canonicalOf(repo)
      return canonical === undefined ? Promise.resolve(NO_READ) : refresh(canonical, options?.whole === true ? { whole: true } : {})
    },
    // Deliveries for one repo apply one at a time; a gap read a delivery starts runs after the queue moves on (#2730 lost its link deliveries queued behind one). Each loads the repo's issue or PR list, changes one record and saves the whole list, so two in flight at once lost a
    // write (#2710 opened and was linked under #2396 two seconds apart, and the hub kept it with no parent). Deliveries for different repos still run side by side.
    applyDelivery(frame) {
      const key = deliveryRepoKey(frame)
      const run = (deliveryChains.get(key) ?? Promise.resolve()).then(() => applyDeliveryNow(frame))
      const settled = run.then(
        () => undefined,
        () => undefined,
      )
      deliveryChains.set(key, settled)
      void settled.then(() => {
        if (deliveryChains.get(key) === settled) deliveryChains.delete(key)
      })
      return run.then((outcome) => (typeof outcome === 'function' ? outcome() : outcome))
    },
  }
}

/** The events whose patch names an edge between two issues. */
const EDGE_EVENTS = new Set(['sub_issues', 'issue_dependencies'])
/** docketship#431: the patch `webhookState` builds for a branch `push`: the ref it moved and whether it deleted it. */
const PushStateSchema = z.object({ ref: z.string(), deleted: z.boolean().optional() })

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The one issue a `sub_issues` (the child) or `issue_dependencies` (the blocked issue) payload names in `repo`, or null for another event or an issue of another repo. */
function edgeIssueOf(repo: string, event: string, state: unknown): number | null {
  if (!isRecord(state)) return null
  const ref = event === 'sub_issues' ? state.sub_issue : event === 'issue_dependencies' ? state.blocked_issue : undefined
  if (!isRecord(ref) || typeof ref.number !== 'number' || !Number.isInteger(ref.number) || ref.number <= 0) return null
  return otherRepo({ repository: isRecord(ref.repository) ? ref.repository : undefined, repository_url: ref.repository_url }, repo) === undefined ? ref.number : null
}

/**
 * #2983: the open issue an `issues` or `issue_comment` payload changes, with the `updated_at` it carries; null for a deleted or closed issue, a comment on a pull request, or a payload with no number.
 * The reducers copy the held blockers for these events, because GitHub's payload lists none.
 */
function deliveryIssueOf(event: string, state: unknown): { number: number; updatedAt: string } | null {
  if (event !== 'issues' && event !== 'issue_comment') return null
  if (!isRecord(state) || !isRecord(state.issue)) return null
  const { number, updated_at: updatedAt } = state.issue
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0 || typeof updatedAt !== 'string') return null
  if (event === 'issues' && (state.action === 'deleted' || state.issue.state === 'closed')) return null
  if (event === 'issue_comment' && 'pull_request' in state.issue) return null
  return { number, updatedAt }
}

/** #4559: the head SHA a commit `status` payload names, or null for a payload with none. */
function statusShaOf(state: unknown): string | null {
  return isRecord(state) && typeof state.sha === 'string' && state.sha !== '' ? state.sha : null
}

/** The repo a relay frame names, lowercased: the key of its delivery queue. '' for a frame that names none. */
function deliveryRepoKey(frame: unknown): string {
  let json: unknown = frame
  if (typeof frame === 'string') {
    try {
      json = JSON.parse(frame)
    } catch {
      return ''
    }
  }
  const parsed = FrameSchema.safeParse(json)
  return parsed.success && parsed.data.type === 'delivery' ? parsed.data.repo.toLowerCase() : ''
}
