// docketship#4084 (reqts/merge-batch.md): a fake GitHub and a hub GitHub runner for the merge batch tests. The fake holds the open PRs, the base head, the refs the hub creates, and each commit's tree
// as the sorted list of PR heads merged into it, so a squash landing and the candidate compare as real trees would. Deadlines are the real `createRowDeadlines` over a manual timer. Nothing reaches gh.
import { createGithubRunner, type GithubRunnerOptions } from '../../packages/hub/src/automation-github.ts'
import { createAutomationWriter, readSharedLedger, writableAutomationStore, type HeldThread } from '../../packages/hub/src/index.ts'
import type { BatchCheckRunner } from '../../packages/hub/src/merge-batch.ts'
import { createRowDeadlines } from '../../packages/hub/src/row-deadlines.ts'
import { createBatchCheckProgress } from '../../packages/hub/src/batch-check-progress.ts'
import { createHubOwnerLeases } from '../../packages/core/src/automation-owner.ts'
import { foldBatches, type BatchFold } from '../../src/core/batch-state.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type LedgerSnapshot, type PrSnapshot, type RepoPolicy } from '../../src/core/model.ts'
import { createEffectClaims } from '../../src/state/effect-claims.ts'
import { createMemoryStateStore } from '../../src/state/memory-state-store.ts'
import { testRowFeed } from './hub-row-feed.ts'
import { isMergeChecksRead, mergeChecksResponse } from './merge-checks-gh.ts'
import { iso, MIN, pr, REPO, T0 } from './runtime-fixtures.ts'

export const headOf = (n: number, version = 1): string => `${version}${String(n).padStart(3, '0')}`.repeat(10)
export const prKey = (n: number, repo = REPO): string => `pr:${repo}#${n}`

/** A green, due PR: opened over 6 hours ago, older for a smaller number, so the lane ranks 7, 8, 9. */
export const greenPr = (n: number, over: Partial<PrSnapshot> = {}): PrSnapshot =>
  pr({ key: prKey(n, over.repo), number: n, url: `https://github.com/${over.repo ?? REPO}/pull/${n}`, headRef: `story/${n}`, headSha: headOf(n), checks: 'success', checksAt: iso(MIN), createdAt: iso((n - 600) * MIN), ...over })

export const BATCH_POLICY: RepoPolicy = { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low', checks: { batch: ['integration'] }, mergeBatch: { max: 4, formWindowMs: 10 * MIN, testTimeoutMs: 45 * MIN } }

type CheckResult = 'success' | 'failure' | 'pending'

export class BatchGithub {
  prs: PrSnapshot[]
  calls: string[][] = []
  /** The rules on `develop`; a `merge_queue` entry makes it a queue base. */
  rules: Array<{ type: string }> = []
  rulesFail = false
  base = 'base-0'
  trees = new Map<string, string[]>([['base-0', []]])
  refs = new Map<string, string>()
  merged = new Set<number>()
  /** The result of the `integration` check on every candidate sha. */
  candidateChecks: CheckResult = 'pending'
  /** docketship#4685: the check names every candidate sha reports, `integration` unless the policy's `checks.batch` names others. */
  checkNames: string[] = ['integration']
  /** docketship#4085: when set, the `integration` check of a candidate reads this function of the PR heads merged into it (its tree), so a batch breaks only where a bad PR (or pair) is in it. Overrides `candidateChecks`. */
  checkOf: ((tree: readonly string[]) => CheckResult) | null = null
  /** A head whose merge into the candidate answers 409. */
  conflictHead: string | null = null
  /** PR numbers whose next merge-time check read shows a check still running, which the merger refuses as retryable. */
  runningOnce = new Set<number>()
  /** A PR GitHub shows retargeted before the mirror does: its live base by number. */
  liveBase = new Map<number, string>()
  /** A commit another person pushes to the base right after the first PR merge. */
  strayPush = false
  private readonly heads = new Map<number, string>()
  private seq = 0

  constructor(prs: PrSnapshot[], readonly repo = REPO) {
    this.prs = prs
    for (const p of prs) this.heads.set(p.number, p.headSha as string)
  }

  /** A push to PR `n`: a new head whose checks already read green. */
  push(n: number, sha: string): void {
    this.heads.set(n, sha)
    this.prs = this.prs.map((p) => (p.number === n ? { ...p, headSha: sha } : p))
  }

  add(p: PrSnapshot): void {
    this.heads.set(p.number, p.headSha as string)
    this.prs = [...this.prs, p]
  }

  private commit(parts: readonly string[], prefix: string): string {
    const sha = `${prefix}-${++this.seq}`
    this.trees.set(sha, [...new Set(parts)].sort())
    return sha
  }

  run = async (args: readonly string[]): Promise<{ stdout: string; stderr: string }> => {
    this.calls.push([...args])
    const out = (value: unknown) => ({ stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' })
    const field = (name: string): string => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1) ?? ''
    const path = args[1] ?? ''
    if (args[0] === 'pr' && args[1] === 'view') {
      const n = Number(args[2])
      return out({ state: this.merged.has(n) ? 'MERGED' : 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: this.heads.get(n), baseRefName: this.liveBase.get(n) ?? 'develop', closingIssuesReferences: [] })
    }
    if (args[0] === 'repo' && args[1] === 'view') return out({ defaultBranchRef: { name: 'develop' } })
    if (args[0] === 'pr' && args[1] === 'merge') {
      if (args.includes('--auto')) return out('')
      const n = Number(args[2])
      const head = args[args.indexOf('--match-head-commit') + 1] as string
      if (this.heads.get(n) !== head) throw new Error('gh: Head branch was modified')
      this.merged.add(n)
      this.base = this.commit([...(this.trees.get(this.base) ?? []), head], 'base')
      if (this.strayPush) {
        this.strayPush = false
        this.base = this.commit([...(this.trees.get(this.base) ?? []), 'someone-else'], 'base')
      }
      this.prs = this.prs.filter((p) => p.number !== n)
      return out('')
    }
    // First: the candidate query holds the same CheckRun fragment the merger's check read is told by.
    if (args[0] === 'api' && path === 'graphql' && args.some((a) => a.includes('object(oid:'))) {
      const result = this.checkOf === null ? this.candidateChecks : this.checkOf(this.trees.get(field('oid')) ?? [])
      const done = result !== 'pending'
      const nodes = this.checkNames.map((name) => ({ __typename: 'CheckRun', name, status: done ? 'COMPLETED' : 'IN_PROGRESS', conclusion: done ? result.toUpperCase() : null }))
      return out({ data: { repository: { object: { statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } } } })
    }
    if (isMergeChecksRead(args)) {
      const n = Number(field('number'))
      const running = this.runningOnce.delete(n)
      return out(mergeChecksResponse(this.heads.get(n) as string, [{ __typename: 'CheckRun', name: 'unit', status: running ? 'IN_PROGRESS' : 'COMPLETED', conclusion: running ? null : 'SUCCESS' }]))
    }
    if (path.startsWith(`repos/${this.repo}/rules/branches/`)) {
      if (this.rulesFail) throw new Error('gh: HTTP 502')
      return out(this.rules)
    }
    if (path === `repos/${this.repo}/git/ref/heads/develop`) return out({ object: { sha: this.base } })
    if (path.startsWith(`repos/${this.repo}/git/ref/heads/`)) {
      const sha = this.refs.get(path.slice(`repos/${this.repo}/git/ref/heads/`.length))
      if (sha === undefined) throw new Error('gh: Not Found (HTTP 404)')
      return out({ object: { sha } })
    }
    if (path === `repos/${this.repo}/git/refs`) {
      const name = field('ref').replace('refs/heads/', '')
      if (this.refs.has(name)) throw new Error('gh: Reference already exists (HTTP 422)')
      this.refs.set(name, field('sha'))
      return out({ ref: field('ref'), object: { sha: field('sha') } })
    }
    if (path === `repos/${this.repo}/merges`) {
      const name = field('base')
      const head = field('head')
      if (head === this.conflictHead) throw new Error('gh: Merge conflict (HTTP 409)')
      const onto = this.refs.get(name)
      if (onto === undefined) throw new Error('gh: Base does not exist (HTTP 404)')
      const sha = this.commit([...(this.trees.get(onto) ?? []), head], 'cand')
      this.refs.set(name, sha)
      return out({ sha })
    }
    if (path.startsWith(`repos/${this.repo}/git/refs/heads/`) && args.includes('DELETE')) {
      this.refs.delete(path.replace(`repos/${this.repo}/git/refs/heads/`, ''))
      return out('')
    }
    // docketship#5244: the probe of the base alone is a new commit on the base's tree, with the base as its one parent.
    if (path === `repos/${this.repo}/git/commits`) {
      const parent = args.find((a) => a.startsWith('parents[]='))?.slice('parents[]='.length) ?? ''
      const tree = this.trees.get(parent)
      if (tree === undefined) throw new Error('gh: Not Found (HTTP 404)')
      return out({ sha: this.commit(tree, 'cand') })
    }
    if (path.startsWith(`repos/${this.repo}/git/commits/`)) {
      const tree = this.trees.get(path.slice(`repos/${this.repo}/git/commits/`.length))
      if (tree === undefined) throw new Error('gh: Not Found (HTTP 404)')
      return out({ tree: { sha: tree.join('+') || 'empty' } })
    }
    return out('[]')
  }

  /** The `gh pr merge` calls, in order. */
  prMerges(): string[][] {
    return this.calls.filter((c) => c[0] === 'pr' && c[1] === 'merge')
  }
  /** The refs the hub asked GitHub to create. */
  refCreates(): string[][] {
    return this.calls.filter((c) => c[1] === `repos/${this.repo}/git/refs`)
  }
  /** The heads merged into a candidate, in order. */
  candidateMerges(): string[] {
    return this.calls.filter((c) => c[1] === `repos/${this.repo}/merges`).map((c) => c.find((a) => a.startsWith('head='))?.slice(5) ?? '')
  }
  /** The reads of a candidate sha's checks. */
  checkReads(): string[][] {
    return this.calls.filter((c) => c[1] === 'graphql' && c.some((a) => a.includes('object(oid:')))
  }
  refDeletes(): string[][] {
    return this.calls.filter((c) => c.includes('DELETE') && (c[1] ?? '').includes('/git/refs/heads/docketship/batch/'))
  }
}

/** `repo` names the one repo the fake serves (default `acme/app`); `escalate` is the hub heal's story filing for a repair the lane records itself. */
export async function batchRig(o: { prs?: PrSnapshot[]; policy?: RepoPolicy; lease?: boolean; checkRunner?: BatchCheckRunner; repo?: string; escalate?: GithubRunnerOptions['escalate'] } = {}) {
  const repo = o.repo ?? REPO
  const clock = { at: T0 }
  const state = createMemoryStateStore()
  const owner = createHubOwnerLeases({ store: state, holder: 'hub', classes: o.lease === false ? [] : ['github'], runners: new Set(['github']) })
  await owner.tick()
  const github = new BatchGithub(o.prs ?? [greenPr(7, { repo }), greenPr(8, { repo }), greenPr(9, { repo })], repo)
  const policy = o.policy ?? BATCH_POLICY
  github.checkNames = policy.checks?.batch ?? ['integration']
  const timers = new Set<{ at: number; fire: () => void }>()
  /** docketship#4086: the lane card's read of each candidate's checks, as the hub server wires it. */
  const progress = createBatchCheckProgress()
  const automation = createAutomationWriter(writableAutomationStore(state))
  const records: AutomationRecord[] = []
  const warnings: string[] = []
  const stored = async (): Promise<AutomationRecord[]> => (await readSharedLedger(state, () => undefined)).automation.map(([, record]) => record)
  const refresh = async (): Promise<void> => {
    records.splice(0, records.length, ...(await stored()))
  }
  let hubs = 0
  let ids = 0

  /** One hub process over the shared store. `gh` and `ledger` default to the fake and the shared records. */
  const makeRunner = (over: { gh?: GithubRunnerOptions['gh']; readGh?: GithubRunnerOptions['readGh']; ledger?: () => readonly AutomationRecord[] } = {}) => {
    const holder = `hub-${++hubs}`
    const ledger = (): LedgerSnapshot => ({ launches: [], adopted: {}, snoozes: [], automation: [...(over.ledger?.() ?? records)] })
    const snapshot = () => ({ issues: [], prs: github.prs, envs: [], problem: null })
    const policyOf = () => ({ repos: { [repo]: policy } })
    return createGithubRunner({
      rowFeed: testRowFeed({ github: snapshot, threads: () => [], ledger, policy: policyOf }, () => new Date(clock.at)),
      threads: { list: async (): Promise<HeldThread[]> => [], command: async () => ({}) },
      github: () => ({ github: snapshot(), graphs: [] }),
      ledger,
      policy: policyOf,
      automation,
      claims: createEffectClaims({ store: state, holder, warn: () => undefined, now: () => new Date(clock.at) }),
      holds: () => owner.holds('github'),
      gh: over.gh ?? { run: github.run },
      readGh: over.readGh,
      reviewed: { get: () => undefined, has: () => false, mark: () => undefined },
      repoFile: async () => null,
      readBack: async () => ({ failed: [] }),
      inputs: { pendingRequests: () => new Set<string>(), knownEpics: () => undefined, writableEpicIds: () => false, postMergeTrigger: async () => undefined, recoverStaleChecks: async () => undefined },
      ...(o.escalate === undefined ? {} : { escalate: o.escalate }),
      batch: {
        ...(o.checkRunner === undefined ? {} : { checkRunner: o.checkRunner }),
        progress,
        deadlines: createRowDeadlines({
          now: () => clock.at,
          schedule: (fire, delayMs) => {
            const timer = { at: clock.at + delayMs, fire }
            timers.add(timer)
            return () => void timers.delete(timer)
          },
        }),
      },
      now: () => new Date(clock.at),
      newId: () => `id${++ids}`,
      warn: (message) => void warnings.push(message),
    })
  }
  const runner = makeRunner()

  return {
    clock,
    github,
    progress,
    state,
    runner,
    makeRunner,
    warnings,
    stored,
    refresh,
    /** One pass, then the ledger poll. */
    async pass(): Promise<void> {
      await runner.pass()
      await runner.settled()
      await refresh()
    },
    /** Moves the clock and fires each deadline that came due, then waits for the passes they asked for. */
    async advance(ms: number): Promise<void> {
      clock.at += ms
      for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
        if (timer.at > clock.at || !timers.delete(timer)) continue
        timer.fire()
        await runner.settled()
      }
      await refresh()
    },
    /** A finished-check delivery for `sha`. */
    async checked(sha: string): Promise<void> {
      runner.commitChecked(repo, sha)
      await runner.settled()
      await refresh()
    },
    async batches(): Promise<BatchFold[]> {
      return foldBatches(await stored())
    },
    /** The sha the batch ref points at now. */
    candidate(): string {
      return [...github.refs.values()].at(-1) ?? 'no candidate ref'
    },
  }
}
