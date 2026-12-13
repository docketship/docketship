// docketship#4084 (reqts/merge-batch.md § Hub service): on a repo that sets `merge_batch` and has no merge queue, the due PRs of one base are merged onto `docketship/batch/<id>`, the batch checks are read
// on that sha, and a green batch lands through `mergeThenRecord`, one PR at a time in batch order. Every transition is `step` (src/core/batch-state.ts), written as a `batch` record.
//
// The github runner calls `run` inside its pass, with the lease held. Nothing here polls a batch's checks: they are read when a finished-check delivery names the candidate sha, once after a restart,
// and once more at `testBy`. A deadline (`RowDeadlines`, one per open batch) and a delivery only ask for a pass.
import { z } from 'zod'
import { batchRecord, foldBatches, isOpenBatch, step, type BatchEvent, type BatchFold, type BatchState, type OpenBatchState, type PrRef } from '../../../src/core/batch-state.ts'
import { runsLocally } from '../../../src/core/batch-check-commands.ts'
import { batchBranch, batchSettingsOf, batchTargetOf, batchVerdict, isBatchOf, probeBranch, standingOf, type CandidateContext } from '../../../src/core/batch-lane.ts'
import { dueCandidates } from '../../../src/core/automation.ts'
import { collapseContexts } from '../../../src/core/checks.ts'
import { HEAL_INVARIANTS, healRecord, type HealRepair } from '../../../src/core/heal.ts'
import { laneHoldOf, laneSubject, pauseOf, WORKSPACE_LANE } from '../../../src/core/merge-pause.ts'
import { spentMergeRecord } from '../../../src/core/merge-spent.ts'
import type { AutomationAction, AutomationRecord, PolicySnapshot, PrSnapshot, Row, SubjectKey } from '../../../src/core/model.ts'
import { readMergeQueue } from '../../../src/github-writes/merge-pr.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import type { EffectClaims, HeldClaim } from '../../../src/state/effect-claims.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { BatchCheckProgress } from './batch-check-progress.ts'
import type { MergePerformed } from './automation/github-effects.ts'
import type { RowDeadlines } from './row-deadlines.ts'

/** How long after a step that GitHub may clear on its own (a retryable refusal, a failed read) the batch asks for another pass. */
const RETRY_MS = 30_000
/** Restarts of a candidate's local checks after a rejected run. */
const MAX_CHECK_RESTARTS = 2
/** The config of a batch whose repo file no longer turns batching on: only `opted-out` runs on it, which reads none of these. */
const NO_CONFIG = { max: 2, formWindowMs: 0, testTimeoutMs: 0, pauseAbandonMs: 0 }

type MergeAction = Extract<AutomationAction, { rule: 'auto-merge' }>

/** docketship#4685: one local run of the `checks.batch` checks on a candidate sha. `pr` is the first PR of the batch (the agent's check command names a PR); `subject` is the batch's subject key. */
export interface BatchCheckInput {
  repo: string
  sha: string
  pr: number
  subject: string
}

/** docketship#4685: starts and stops the local runner on the agent that holds a repo's checkout (the hub's `agentCheck.run` and `abort` for the `batch-check` kind). */
export interface BatchCheckRunner {
  /** Resolves when the agent's run ends; the statuses it posted are the result. */
  run(input: BatchCheckInput): Promise<unknown>
  /** Ends the run `input` names; a run that is not in flight is a no-op. */
  abort(input: BatchCheckInput): Promise<void>
}

export interface MergeBatchOptions {
  deadlines: RowDeadlines
  /** docketship#4685: the local runner of `checks.batch`. Used for a repo whose names it runs (`runsLocally`); absent: the repo's own CI reports them. */
  checkRunner?: BatchCheckRunner
  /** docketship#4086: where each read of a candidate's checks is noted for the picker's lane card. Absent: none is kept. */
  progress?: BatchCheckProgress
  /** A read names its repo, so it runs on the App token; a write names none, so it runs on the lease-gated login. */
  gh: Pick<GitHubPort, 'run'>
  claims: EffectClaims | null
  /** `mergeThenRecord` over the runner's merger: one claim per PR head, merge at that head, then the `auto-merge` record. */
  merge: (action: MergeAction) => Promise<MergePerformed>
  /** The merged ledger's automation records, this process's own writes included. */
  records: () => readonly AutomationRecord[]
  record: (record: AutomationRecord, commandId: string) => Promise<void>
  /** docketship#5009: files or comments the invariant's story for a `heal:batch-failed` or `heal:batch-tree-mismatch` record just written (`HubHeal.escalate`). Absent: no story. */
  escalate?: (repair: HealRepair) => Promise<void>
  /** Asks the runner for a pass. */
  wake: () => void
  now: () => Date
  newId: () => string
  warn: (message: string) => void
  log: (message: string) => void
}

/** What one pass hands the batch lane. */
interface BatchLaneState {
  /** The rows the pass read: the standing `auto` PR rows and the rows of {@link MergeBatch.memberSubjects}. */
  rows: readonly Row[]
  rowOf: (key: SubjectKey) => Row | undefined
  /** Every open PR. */
  prs: readonly PrSnapshot[]
  policy: PolicySnapshot
  /** docketship#4702: the shared `autostart:repos` allowlist; a head that waits for its done-check joins no batch. */
  autostartRepos: readonly string[] | null
}

export interface MergeBatch {
  /** The PR rows of the open batches, which the pass must read. */
  memberSubjects(): SubjectKey[]
  /** Moves every open batch as far as it can, forms new ones, and returns the PR rows the one-per-tick lane must not merge this pass. */
  run(state: BatchLaneState): Promise<Set<SubjectKey>>
  /** A finished check on `sha`: the candidate of a testing batch is read at the next pass, which this asks for. */
  commitChecked(repo: string, sha: string): void
}

const prKey = (repo: string, number: number): SubjectKey => `pr:${repo}#${number}` as SubjectKey

const RefSchema = z.object({ object: z.object({ sha: z.string().min(1) }) })
const CommitSchema = z.object({ tree: z.object({ sha: z.string().min(1) }) })
const MergedSchema = z.object({ sha: z.string().min(1) })
const LivePrSchema = z.object({ state: z.string(), headRefOid: z.string(), baseRefName: z.string() })

const CANDIDATE_CHECKS_QUERY = `query($owner:String!,$name:String!,$oid:GitObjectID!,$after:String){repository(owner:$owner,name:$name){object(oid:$oid){... on Commit{statusCheckRollup{contexts(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{__typename ... on CheckRun{name status conclusion startedAt completedAt} ... on StatusContext{context state createdAt}}}}}}}}`
const ContextSchema = z.object({ __typename: z.string(), name: z.string().nullish(), context: z.string().nullish(), status: z.string().nullish(), conclusion: z.string().nullish(), state: z.string().nullish(), startedAt: z.string().nullish(), completedAt: z.string().nullish(), createdAt: z.string().nullish() })
const CandidateSchema = z.object({ data: z.object({ repository: z.object({ object: z.object({
  statusCheckRollup: z.object({ contexts: z.object({ nodes: z.array(ContextSchema), pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }) }) }).nullable(),
}).nullable() }) }) })

/** docketship#4085: the probe a bisecting batch is waiting on, built in this process or found again after a restart. */
interface BuiltProbe {
  prefix: number
  branch: string
  candidateSha: string
  repo: string
}

/** One batch while a pass works on it: its fold, with the repo and base its subject names. */
interface Held extends BatchFold {
  repo: string
  base: string
}

/** What one pass reads once and every batch of it shares. */
interface PassView {
  state: BatchLaneState
  /** The due PRs by lowercase repo, ranked as the lane ranks them. Read once, before the pass merges anything. */
  due: Map<string, PrSnapshot[]>
  /** The PR rows this pass merged: the pass's ledger copy may not show the merge yet, so the lane must not offer them. */
  merged: Set<SubjectKey>
}

export function createMergeBatch(options: MergeBatchOptions): MergeBatch {
  const { deadlines, gh, claims, warn, log } = options
  /** The testing batches a delivery named since the last pass read them. */
  const toRead = new Set<string>()
  /** The batches this process has handled. A testing batch not in it was built before a restart, so a delivery may have been missed. */
  const seen = new Set<string>()
  /** The batch of each candidate sha under test, by `repo@sha`, so a delivery is matched without folding the ledger: the hub gets one per finished check of every repo. A pass rebuilds it, after a restart too. */
  const candidates = new Map<string, string>()
  const candidateKey = (repo: string, sha: string): string => `${repo.toLowerCase()}@${sha}`
  const noteCandidate = (batch: { id: string; repo: string }, state: BatchState): void => {
    if (state.kind === 'testing') candidates.set(candidateKey(batch.repo, state.candidateSha), batch.id)
  }
  /** The instant each armed batch deadline was armed for. */
  const armed = new Map<string, number>()
  /** docketship#4685: the policy of the pass in progress, which `build` reads for the repo's `checks.batch` names. */
  let passPolicy: PolicySnapshot | undefined
  /** docketship#4685: the local check runs this process started, by candidate branch, until the run ends or its branch is deleted. After a restart it is empty; the agent's own limit ends a run the hub no longer knows. */
  const checkRuns = new Map<string, BatchCheckInput>()
  /** docketship#5151: the newest candidate sha of each batch whose checks read red, in memory. Red prefixes only shrink, so when a green probe ends a bisect the PR it blames is the one the last red candidate added last. A hub restart empties it. */
  const lastRed = new Map<string, string>()
  /** The restarts each candidate sha has had after its run rejected, in memory; a hub restart resets it. */
  const rerunCounts = new Map<string, number>()
  /** Batch ids whose checks this process started, so the first testing pass after a build is not taken for a hub restart. */
  const startedHere = new Set<string>()
  /** The instant after which a batch whose run rejected starts it again, by batch id. */
  const rerunAt = new Map<string, number>()
  /** docketship#4085: the probe each bisecting batch waits on, by batch id. After a restart it is empty, and the pass finds the probe's branch again. */
  const probes = new Map<string, BuiltProbe>()

  const folds = (): BatchFold[] => foldBatches(options.records())
  const held = (fold: BatchFold): Held | null => {
    const target = batchTargetOf(fold.subject)
    return target === null ? null : { ...fold, ...target }
  }
  const openBatches = (): Held[] => folds().filter((fold) => isOpenBatch(fold.state)).flatMap((fold) => held(fold) ?? [])

  const read = async (repo: string, path: string): Promise<unknown> => JSON.parse((await gh.run(['api', path], { repo })).stdout)
  const headOfBranch = async (repo: string, branch: string): Promise<string> => RefSchema.parse(await read(repo, `repos/${repo}/git/ref/heads/${branch}`)).object.sha
  const treeOf = async (repo: string, sha: string): Promise<string> => CommitSchema.parse(await read(repo, `repos/${repo}/git/commits/${sha}`)).tree.sha
  const livePr = async (repo: string, number: number): Promise<z.infer<typeof LivePrSchema>> =>
    LivePrSchema.parse(JSON.parse((await gh.run(['pr', 'view', String(number), '--repo', repo, '--json', 'state,headRefOid,baseRefName'], { repo })).stdout))

  /** docketship#4685: starts the local runner on a built candidate, for a repo whose `checks.batch` names it runs. The run is not awaited: its commit statuses are the result, and a failure to start leaves the batch to its `test_timeout`. */
  function startChecks(batch: Held, prs: readonly PrRef[], branch: string, candidateSha: string): void {
    const runner = options.checkRunner
    const first = prs[0]
    if (runner === undefined || first === undefined) return
    if (!runsLocally(batchSettingsOf(passPolicy?.repos[batch.repo.toLowerCase()])?.checks ?? [])) return
    if (checkRuns.has(branch)) return
    startedHere.add(batch.id)
    const input: BatchCheckInput = { repo: batch.repo, sha: candidateSha, pr: first.number, subject: batch.subject }
    checkRuns.set(branch, input)
    const ended = (): void => {
      if (checkRuns.get(branch) === input) checkRuns.delete(branch)
    }
    runner.run(input).then(ended, (error: unknown) => {
      ended()
      warn(`merge batch ${batch.id}: the local batch checks of ${batch.repo}@${candidateSha.slice(0, 7)} did not run: ${errorMessage(error)}`)
      // The agent link dropped or the run died: the next pass starts it again, at most twice per candidate sha.
      const restarts = rerunCounts.get(candidateSha) ?? 0
      if (restarts >= MAX_CHECK_RESTARTS) return
      rerunCounts.set(candidateSha, restarts + 1)
      rerunAt.set(batch.id, options.now().getTime() + RETRY_MS)
      retryLater(batch)
    })
  }

  /** docketship#4685: ends the local run on a branch that is about to be deleted, so a dropped batch stops spending the machine. */
  function stopChecks(id: string, branch: string): void {
    const input = checkRuns.get(branch)
    if (input === undefined) return
    checkRuns.delete(branch)
    options.checkRunner?.abort(input).catch((error: unknown) => warn(`merge batch ${id}: the local batch checks on ${branch} were not stopped: ${errorMessage(error)}`))
  }

  async function deleteRef(repo: string, id: string, branch: string): Promise<void> {
    stopChecks(id, branch)
    try {
      await gh.run(['api', `repos/${repo}/git/refs/heads/${branch}`, '-X', 'DELETE'])
    } catch (error) {
      // A probe branch that was never built has nothing to delete.
      if (/HTTP 404|HTTP 422/.test(errorMessage(error))) return
      warn(`merge batch ${id}: the branch ${branch} on ${repo} was not deleted: ${errorMessage(error)}`)
    }
  }
  const deleteBranch = (repo: string, id: string): Promise<void> => deleteRef(repo, id, batchBranch(id))

  /** The candidate's check contexts, across pages, with a re-run check's superseded runs dropped. */
  async function candidateContexts(repo: string, sha: string): Promise<CandidateContext[]> {
    const [owner, name] = repo.split('/')
    const nodes: Array<z.infer<typeof ContextSchema>> = []
    let after: string | null = null
    for (;;) {
      const args = ['api', 'graphql', '-f', `query=${CANDIDATE_CHECKS_QUERY}`, '-f', `owner=${owner ?? ''}`, '-f', `name=${name ?? ''}`, '-f', `oid=${sha}`]
      if (after !== null) args.push('-f', `after=${after}`)
      const object = CandidateSchema.parse(JSON.parse((await gh.run(args, { repo })).stdout)).data.repository.object
      const page = object?.statusCheckRollup?.contexts
      if (page === undefined) break
      nodes.push(...page.nodes)
      if (!page.pageInfo.hasNextPage || page.pageInfo.endCursor === null || page.pageInfo.endCursor === after) break
      after = page.pageInfo.endCursor
    }
    return collapseContexts(nodes).map((n) => ({ name: n.name ?? n.context ?? '', status: n.status ?? null, conclusion: n.conclusion ?? null, state: n.state ?? null, completedAt: n.completedAt ?? null }))
  }

  /** Writes `state` as the batch's newest record. Two transitions of one pass share a clock reading, and the fold orders records by `at`, so each is at least 1 ms after the last. */
  async function write(batch: { id: string; repo: string; base: string; at?: string }, state: BatchState): Promise<Held> {
    const at = new Date(Math.max(options.now().getTime(), batch.at === undefined ? 0 : Date.parse(batch.at) + 1)).toISOString()
    const record = batchRecord(batch.repo, batch.base, batch.id, state, at, { messageId: null })
    // Before the write: a check can finish while the record is on its way to the store.
    noteCandidate(batch, state)
    await options.record(record, options.newId())
    seen.add(batch.id)
    log(`merge batch ${batch.id} (${batch.repo} ${batch.base}): ${state.kind}${state.kind === 'abandoned' ? ` (${state.reason})` : ''} ${state.prs.map((p) => `#${p.number}`).join(' ')}`)
    return { id: batch.id, subject: record.threadId, repo: batch.repo, base: batch.base, state, at }
  }

  function arm(batch: Held, atMs: number): void {
    if (atMs <= options.now().getTime() || armed.get(batch.subject) === atMs) return
    armed.set(batch.subject, atMs)
    deadlines.set(batch.subject, atMs, () => {
      armed.delete(batch.subject)
      options.wake()
    })
  }
  const retryLater = (batch: Held): void => arm(batch, options.now().getTime() + RETRY_MS)

  /** One deadline per open batch: `formedBy` while forming, `testBy` while testing or bisecting. An ended batch has none. */
  function schedule(batch: Held): void {
    const state = batch.state
    if (state.kind === 'forming') return arm(batch, Date.parse(state.formedBy))
    if (state.kind === 'testing' || state.kind === 'bisecting') return arm(batch, Date.parse(state.testBy))
    armed.delete(batch.subject)
    deadlines.cancel(batch.subject)
  }

  /** Applies `event` and writes the new state; null when the table has no such transition. An ended batch loses its branch, and a landed one has its tree compared first. */
  async function apply(batch: Held, view: PassView, event: BatchEvent): Promise<Held | null> {
    const result = step(batch.state, event, options.now(), batchSettingsOf(view.state.policy.repos[batch.repo.toLowerCase()]) ?? NO_CONFIG)
    if (!result.ok) return null
    // docketship#4085: the PR a check run just blamed is marked before the batch moves on, so a failed write leaves the batch bisecting and the next pass reads the probe again.
    const blamed = blamedBy(batch.state, result.state)
    if (blamed !== null) await markBlamed(batch, blamed)
    const next = await write(batch, result.state)
    schedule(next)
    // A probe's branch is spent once its result is in: the next probe, or the end of the batch, does not use it.
    if (batch.state.kind === 'bisecting' && !(next.state.kind === 'bisecting' && next.state.probe.prefix === batch.state.probe.prefix)) {
      probes.delete(batch.id)
      await deleteRef(batch.repo, batch.id, probeBranch(batch.id, batch.state.probe.prefix))
    }
    if (!isOpenBatch(next.state)) {
      toRead.delete(next.id)
      options.progress?.forget(next.id)
      if (next.state.kind === 'landed' && batch.state.kind === 'landing' && batch.state.candidateSha !== undefined) await verifyTree(next, batch.state.candidateSha)
      // A forming batch has no branch yet; a build that failed part way deletes its own.
      if (batch.state.kind !== 'forming') await deleteBranch(next.repo, next.id)
    }
    return next
  }

  /** The PR a transition out of `testing` or `bisecting` names as the first red one, or null. */
  function blamedBy(from: BatchState, to: BatchState): PrRef | null {
    if (from.kind !== 'testing' && from.kind !== 'bisecting') return null
    return to.kind === 'landing' || to.kind === 'landed' ? to.guilty : null
  }

  /** docketship#4085: `heal:batch-failed` keyed by the blamed head sha, exactly as `queue-ejected` writes its record. `prFacts` reads it as red with the reason `failed the batch run`; the Fix rule starts one thread per red head sha. */
  async function markBlamed(batch: Held, pr: PrRef): Promise<void> {
    const subject = prKey(batch.repo, pr.number)
    if (options.records().some((r) => r.rule === 'heal:batch-failed' && r.threadId === subject && r.key === pr.headSha)) return
    // docketship#5151: the Fix brief names the candidate sha whose local check log holds the failure. It is written first, so the row that reads `heal:batch-failed` finds it.
    const candidateSha = lastRed.get(batch.id)
    lastRed.delete(batch.id)
    if (candidateSha !== undefined) {
      try {
        await options.record({ threadId: subject, rule: 'batch-candidate', key: pr.headSha, value: candidateSha, at: options.now().toISOString(), messageId: null, status: 'sent' }, `hub:batch-candidate:${options.newId()}`)
      } catch (error) {
        toRead.add(batch.id)
        retryLater(batch)
        throw error
      }
    }
    const repair: HealRepair = { subject, invariant: 'batch-failed', cause: pr.headSha, reversal: HEAL_INVARIANTS['batch-failed']?.reversal ?? '', at: options.now().toISOString(), commandId: `hub:heal:${options.newId()}` }
    try {
      await options.record({ ...healRecord(repair), messageId: null, status: 'sent' }, repair.commandId)
    } catch (error) {
      // The probe's checks were read and the delivery that named them is spent, so ask for the read again.
      toRead.add(batch.id)
      retryLater(batch)
      throw error
    }
    await options.escalate?.(repair)
  }

  /** After the last merge: the base's tree must be the tree the batch tested. A difference (a commit pushed during landing) pauses the repo's lane for the owner. */
  async function verifyTree(batch: Held, candidateSha: string): Promise<void> {
    try {
      const baseSha = await headOfBranch(batch.repo, batch.base)
      if ((await treeOf(batch.repo, baseSha)) === (await treeOf(batch.repo, candidateSha))) return
      const subject = laneSubject(batch.repo)
      const at = options.now().toISOString()
      const reason = `batch ${batch.id} landed a ${batch.base} tree that differs from the tree it tested (candidate ${candidateSha}, ${batch.base} ${baseSha})`
      const repair: HealRepair = { subject, invariant: 'batch-tree-mismatch', cause: candidateSha, reversal: HEAL_INVARIANTS['batch-tree-mismatch']?.reversal ?? '', at, commandId: `hub:heal:${options.newId()}` }
      await options.record({ ...healRecord(repair), messageId: null }, repair.commandId)
      await options.record({ threadId: subject, rule: 'merge-pause', key: null, value: reason, at, messageId: null }, options.newId())
      await options.escalate?.(repair)
      warn(`merge batch ${batch.id}: ${reason}; the lane of ${batch.repo} is paused`)
    } catch (error) {
      warn(`merge batch ${batch.id}: the landed tree of ${batch.repo} ${batch.base} was not compared with candidate ${candidateSha}: ${errorMessage(error)}`)
    }
  }

  const laneHeld = (view: PassView, repo: string): boolean => laneHoldOf(repo, options.records(), view.state.policy.repos[repo.toLowerCase()]?.mergeFreeze ?? [], options.now()) !== null

  /** The `paused-too-long` event while the repo's switch or the workspace's is on, else null. A freeze window ends on its own, so it never abandons a batch. */
  function pauseEvent(repo: string): BatchEvent | null {
    const records = options.records()
    const pause = pauseOf(records, laneSubject(repo)) ?? pauseOf(records, WORKSPACE_LANE)
    return pause === null ? null : { type: 'paused-too-long', pausedSince: pause.at }
  }

  /** The PR as the pass's due list holds it: still at the batch's head and still aimed at the batch's base. */
  const dueSnap = (view: PassView, batch: Held, pr: PrRef): PrSnapshot | undefined => view.due.get(batch.repo.toLowerCase())?.find((s) => s.number === pr.number && s.headSha === pr.headSha && s.baseRef === batch.base)

  /** The first PR of `prs` whose head moved, that was retargeted, or that is no longer open. */
  const changedPr = (view: PassView, batch: Held, prs: readonly PrRef[]): PrRef | undefined =>
    prs.find((pr) => !view.state.prs.some((s) => s.repo.toLowerCase() === batch.repo.toLowerCase() && s.number === pr.number && s.headSha === pr.headSha && s.baseRef === batch.base))

  /** Whether a tested PR may still merge: `ready` while it is due, `wait` while GitHub computes its checks or mergeability again, `gone` for anything else (a hold, a review, a conflict, a refused merge). */
  function readiness(view: PassView, batch: Held, pr: PrRef): 'ready' | 'wait' | 'gone' {
    if (dueSnap(view, batch, pr) !== undefined) return 'ready'
    return view.state.rowOf(prKey(batch.repo, pr.number))?.state.facts.kind === 'checking' ? 'wait' : 'gone'
  }

  /** The candidate branch: the base head, with each PR head merged into it in batch order. */
  type Built = { kind: 'built'; candidate: { baseSha: string; branch: string; candidateSha: string } } | { kind: 'conflict'; pr: PrRef } | { kind: 'not-built' }

  /** Where a build puts its candidate: the batch's own branch on the base head, or (docketship#4085) a probe's branch on the batch's `baseSha`. */
  interface BuildTarget {
    branch: string
    instance: string
    baseSha?: string
  }

  /** docketship#5244: an empty commit on `baseSha`'s tree with `baseSha` as its one parent; its sha is the probe of prefix 0. */
  async function baseAlone(batch: Held, baseSha: string): Promise<string> {
    const tree = await treeOf(batch.repo, baseSha)
    const out = await gh.run(['api', `repos/${batch.repo}/git/commits`, '-f', `message=docketship batch ${batch.id}: the base alone`, '-f', `tree=${tree}`, '-f', `parents[]=${baseSha}`])
    return MergedSchema.parse(JSON.parse(out.stdout)).sha
  }

  async function build(batch: Held, prs: readonly PrRef[], target: BuildTarget = { branch: batchBranch(batch.id), instance: `batch:${batch.id}:create-branch` }): Promise<Built> {
    let claim: HeldClaim | undefined
    if (claims !== null) {
      const claimed = await claims.claim({ subject: batch.subject as SubjectKey, kind: 'merge', instance: target.instance })
      if (!claimed.claimed) {
        log(`merge batch ${batch.id}: candidate not built: ${claimed.detail}`)
        return { kind: 'not-built' }
      }
      claim = claimed.claim
    }
    const release = async (): Promise<void> => {
      if (claim !== undefined) await claims?.release(claim)
    }
    const branch = target.branch
    try {
      const baseSha = target.baseSha ?? (await headOfBranch(batch.repo, batch.base))
      // docketship#5244: the probe of the base alone is a new commit on the base's tree, so the batch statuses land on it and never on the base head, which a promotion PR's head reads.
      const startSha = prs.length === 0 ? await baseAlone(batch, baseSha) : baseSha
      await gh.run(['api', `repos/${batch.repo}/git/refs`, '-f', `ref=refs/heads/${branch}`, '-f', `sha=${startSha}`])
      let candidateSha = startSha
      for (const pr of prs) {
        let out: string
        try {
          out = (await gh.run(['api', `repos/${batch.repo}/merges`, '-f', `base=${branch}`, '-f', `head=${pr.headSha}`, '-f', `commit_message=docketship batch ${batch.id}: PR ${pr.number}`])).stdout
        } catch (error) {
          if (!/HTTP 409/.test(errorMessage(error))) throw error
          await deleteRef(batch.repo, batch.id, branch)
          await release()
          return { kind: 'conflict', pr }
        }
        // An empty answer is GitHub's 204: the branch already holds this head.
        if (out.trim() !== '') candidateSha = MergedSchema.parse(JSON.parse(out)).sha
      }
      if (claim !== undefined) await claims?.confirm(claim, { done: options.now().toISOString() })
      startChecks(batch, prs, branch, candidateSha)
      return { kind: 'built', candidate: { baseSha, branch, candidateSha } }
    } catch (error) {
      warn(`merge batch ${batch.id}: the candidate branch ${branch} on ${batch.repo} was not built: ${errorMessage(error)}`)
      await deleteRef(batch.repo, batch.id, branch)
      await release()
      return { kind: 'not-built' }
    }
  }

  /** Each of these moves one batch by one transition. It returns the batch to go on with, or null when it can do nothing more in this pass. */
  async function advanceForming(start: Held, state: Extract<BatchState, { kind: 'forming' }>, view: PassView): Promise<Held | null> {
    const pause = pauseEvent(start.repo)
    if (pause !== null) {
      const ended = await apply(start, view, pause)
      if (ended !== null) return ended
    }
    // A PR that stopped being due (a push, a close, a hold, red checks) leaves; it joins again once it is due.
    const gone = state.prs.find((pr) => dueSnap(view, start, pr) === undefined)
    if (gone !== undefined) return apply(start, view, { type: 'pr-changed', number: gone.number })
    const config = batchSettingsOf(view.state.policy.repos[start.repo.toLowerCase()]) ?? NO_CONFIG
    if (state.prs.length < config.max) {
      const joins = (view.due.get(start.repo.toLowerCase()) ?? []).find(
        (s) => s.baseRef === start.base && s.headSha !== null && !view.merged.has(s.key) && !state.prs.some((p) => p.number === s.number) && standingOf(folds(), start.repo, { number: s.number, headSha: s.headSha }).standing === 'batchable',
      )
      if (joins !== undefined && joins.headSha !== null) {
        return apply(start, view, { type: 'pr-due', pr: { number: joins.number, headSha: joins.headSha }, optedIn: true, baseHasQueue: false, paused: false, openBatch: false })
      }
    }
    if (laneHeld(view, start.repo)) return null
    const full = state.prs.length >= config.max
    if (!full && options.now().getTime() < Date.parse(state.formedBy)) {
      schedule(start)
      return null
    }
    if (state.prs.length < 2) return apply(start, view, { type: 'form-closed', trigger: 'deadline' })
    const queue = await readMergeQueue(gh, start.repo, start.base)
    if (queue === true) return apply(start, view, { type: 'queue-appeared' })
    const built = queue === null ? ({ kind: 'not-built' } as const) : await build(start, state.prs)
    if (built.kind === 'conflict') return apply(start, view, { type: 'conflict', pr: built.pr })
    if (built.kind === 'built') return apply(start, view, { type: 'form-closed', trigger: full ? 'max' : 'deadline', candidate: built.candidate })
    const timedOut = await apply(start, view, { type: 'timeout' })
    if (timedOut === null) retryLater(start)
    return timedOut
  }

  async function advanceTesting(batch: Held, state: Extract<BatchState, { kind: 'testing' }>, view: PassView): Promise<Held | null> {
    const changed = changedPr(view, batch, state.prs)
    if (changed !== undefined) return apply(batch, view, { type: 'pr-changed', number: changed.number })
    const expired = options.now().getTime() >= Date.parse(state.testBy)
    const restarted = !seen.has(batch.id)
    seen.add(batch.id)
    const named = toRead.delete(batch.id)
    const due = rerunAt.get(batch.id)
    const rerun = due !== undefined && options.now().getTime() >= due
    if (rerun) rerunAt.delete(batch.id)
    if (named || restarted || expired || rerun) {
      try {
        const checks = batchSettingsOf(view.state.policy.repos[batch.repo.toLowerCase()])?.checks ?? []
        const contexts = await candidateContexts(batch.repo, state.candidateSha)
        options.progress?.note(batch.id, state.candidateSha, contexts)
        const verdict = batchVerdict(contexts, checks)
        if (verdict === 'fail') lastRed.set(batch.id, state.candidateSha)
        if (verdict !== 'pending') return apply(batch, view, { type: 'batch-checks', candidateSha: state.candidateSha, result: verdict })
        if ((restarted && !startedHere.has(batch.id)) || rerun) startChecks(batch, state.prs, batchBranch(batch.id), state.candidateSha)
      } catch (error) {
        warn(`merge batch ${batch.id}: the checks of ${batch.repo}@${state.candidateSha} were not read: ${errorMessage(error)}`)
        if (!expired) {
          toRead.add(batch.id)
          retryLater(batch)
          return null
        }
      }
    }
    if (expired) return apply(batch, view, { type: 'timeout' })
    // A rejected run waits for its restart: the retry wake replaces the `testBy` one, which the pass after the restart arms again.
    if (rerunAt.has(batch.id)) retryLater(batch)
    else schedule(batch)
    return null
  }

  /**
   * docketship#4085: the probe of the first `prefix` PRs, merged onto the batch's `baseSha`. It is built once (claim `batch:<id>:probe-<prefix>`); a pass after a restart finds the branch a claim that was
   * confirmed left behind, and reads its checks once. Null when the branch could not be built or found: the batch asks for another pass.
   */
  async function ensureProbe(batch: Held, state: Extract<BatchState, { kind: 'bisecting' }>): Promise<BuiltProbe | null> {
    const prefix = state.probe.prefix
    const known = probes.get(batch.id)
    if (known?.prefix === prefix) return known
    const branch = probeBranch(batch.id, prefix)
    const instance = `batch:${batch.id}:probe-${prefix}`
    const remember = (candidateSha: string): BuiltProbe => {
      const probe = { prefix, branch, candidateSha, repo: batch.repo }
      probes.set(batch.id, probe)
      candidates.set(candidateKey(batch.repo, candidateSha), batch.id)
      return probe
    }
    // A confirmed claim means an earlier process built this probe completely: the branch head is its candidate.
    const earlier = claims === null ? null : await claims.inspect({ subject: batch.subject as SubjectKey, kind: 'merge', instance })
    if (earlier?.confirmed === true) {
      try {
        const found = remember(await headOfBranch(batch.repo, branch))
        toRead.add(batch.id)
        return found
      } catch (error) {
        warn(`merge batch ${batch.id}: the probe branch ${branch} on ${batch.repo} was not found: ${errorMessage(error)}`)
        return null
      }
    }
    const built = await build(batch, state.prs.slice(0, prefix), { branch, instance, baseSha: state.baseSha })
    return built.kind === 'built' ? remember(built.candidate.candidateSha) : null
  }

  async function advanceBisecting(batch: Held, state: Extract<BatchState, { kind: 'bisecting' }>, view: PassView): Promise<Held | null> {
    const expired = options.now().getTime() >= Date.parse(state.testBy)
    const probe = await ensureProbe(batch, state)
    if (probe === null) {
      if (expired) return apply(batch, view, { type: 'timeout' })
      retryLater(batch)
      return null
    }
    const named = toRead.delete(batch.id)
    if (named || expired) {
      try {
        const checks = batchSettingsOf(view.state.policy.repos[batch.repo.toLowerCase()])?.checks ?? []
        const verdict = batchVerdict(await candidateContexts(batch.repo, probe.candidateSha), checks)
        if (verdict === 'fail') lastRed.set(batch.id, probe.candidateSha)
        if (verdict !== 'pending') return apply(batch, view, { type: 'probe-result', prefix: probe.prefix, result: verdict })
      } catch (error) {
        warn(`merge batch ${batch.id}: the checks of ${batch.repo}@${probe.candidateSha} were not read: ${errorMessage(error)}`)
        if (!expired) {
          toRead.add(batch.id)
          retryLater(batch)
          return null
        }
      }
    }
    if (expired) return apply(batch, view, { type: 'timeout' })
    schedule(batch)
    return null
  }

  async function advanceGreen(batch: Held, state: Extract<BatchState, { kind: 'green' }>, view: PassView): Promise<Held | null> {
    const pause = pauseEvent(batch.repo)
    if (pause !== null) {
      const ended = await apply(batch, view, pause)
      if (ended !== null) return ended
    }
    const changed = changedPr(view, batch, state.prs)
    if (changed !== undefined) return apply(batch, view, { type: 'pr-changed', number: changed.number })
    // The next pass looks again: the lane's own tick, as for a held PR on the direct path.
    if (laneHeld(view, batch.repo)) return null
    const standing = state.prs.map((pr) => ({ pr, ready: readiness(view, batch, pr) }))
    const gone = standing.find((s) => s.ready === 'gone')
    if (gone !== undefined) return apply(batch, view, { type: 'pr-changed', number: gone.pr.number })
    if (standing.some((s) => s.ready === 'wait')) return null
    const queue = await readMergeQueue(gh, batch.repo, batch.base)
    if (queue === true) return apply(batch, view, { type: 'queue-appeared' })
    if (queue === null) {
      retryLater(batch)
      return null
    }
    // Every head is read before the first merge: the mirror may not show a push yet, and a batch that lands one PR must be able to land them all.
    for (const pr of state.prs) {
      const live = await livePr(batch.repo, pr.number)
      if (live.state !== 'OPEN' || live.headRefOid !== pr.headSha || live.baseRefName !== batch.base) return apply(batch, view, { type: 'pr-changed', number: pr.number })
    }
    const baseHeadSha = await headOfBranch(batch.repo, batch.base)
    if (baseHeadSha !== state.baseSha) return apply(batch, view, { type: 'base-head', baseHeadSha })
    return apply(batch, view, { type: 'land', paused: false, baseHeadSha })
  }

  async function advanceLanding(batch: Held, state: Extract<BatchState, { kind: 'landing' }>, view: PassView): Promise<Held | null> {
    if (laneHeld(view, batch.repo)) return null
    const pr = state.prs[state.landed.length]
    if (pr === undefined) return null
    const key = prKey(batch.repo, pr.number)
    const changed = (): Promise<Held | null> => apply(batch, view, { type: 'pr-changed', number: pr.number })
    /** A step GitHub may clear on its own is tried again; one still refused `test_timeout` after the last merge ends the batch, so it cannot hold the lane for good. */
    const later = async (): Promise<Held | null> => {
      const limit = batchSettingsOf(view.state.policy.repos[batch.repo.toLowerCase()])?.testTimeoutMs ?? 0
      if (options.now().getTime() - Date.parse(batch.at) >= limit) return changed()
      retryLater(batch)
      return null
    }
    const merged = async (): Promise<Held | null> => {
      view.merged.add(key)
      return apply(batch, view, { type: 'pr-merged', number: pr.number })
    }
    const live = await livePr(batch.repo, pr.number)
    if (live.baseRefName !== batch.base) return changed()
    // Merged at the tested head already: this hub stopped after its merge call, or a person pressed Merge.
    if (live.state === 'MERGED' && live.headRefOid === pr.headSha) return merged()
    if (live.state !== 'OPEN' || live.headRefOid !== pr.headSha) return changed()
    const ready = readiness(view, batch, pr)
    if (ready === 'gone') return changed()
    const snap = dueSnap(view, batch, pr)
    if (ready === 'wait' || snap === undefined) return later()
    const result = await options.merge({ rule: 'auto-merge', subject: key, pr: { repo: snap.repo, number: pr.number, url: snap.url }, headSha: pr.headSha })
    if (result.queued === true) return apply(batch, view, { type: 'queue-appeared' })
    if (result.outcome === 'sent') return merged()
    // A claim another runner holds is its merge to finish: the next look reads the PR as merged, or finds the claim freed.
    if (result.claimHeld === true) {
      retryLater(batch)
      return null
    }
    if (result.outcome === 'failed' && spentMergeRecord(options.records(), pr.headSha) !== null) return changed()
    return later()
  }

  function advanceOne(batch: Held, state: OpenBatchState, view: PassView): Promise<Held | null> {
    if (batchSettingsOf(view.state.policy.repos[batch.repo.toLowerCase()]) === null) return apply(batch, view, { type: 'opted-out' })
    switch (state.kind) {
      case 'forming':
        return advanceForming(batch, state, view)
      case 'testing':
        return advanceTesting(batch, state, view)
      case 'green':
        return advanceGreen(batch, state, view)
      case 'landing':
        return advanceLanding(batch, state, view)
      case 'bisecting':
        return advanceBisecting(batch, state, view)
    }
  }

  /** Moves one batch until it waits or ends. A step that throws leaves the batch open, so its PRs stay held and the next pass tries again. */
  async function advance(start: Held, view: PassView): Promise<void> {
    let batch: Held | null = start
    try {
      while (batch !== null && isOpenBatch(batch.state)) batch = await advanceOne(batch, batch.state, view)
    } catch (error) {
      warn(`merge batch ${start.id} (${start.repo} ${start.base}) stopped: ${errorMessage(error)}`)
    }
  }

  /** Forms a batch for each repo and base with batchable due PRs and none open, and names the due PRs the direct lane must leave alone. */
  async function plan(view: PassView): Promise<Set<SubjectKey>> {
    const hold = new Set<SubjectKey>(view.merged)
    for (const [repo, snaps] of view.due) {
      if (batchSettingsOf(view.state.policy.repos[repo]) === null) continue
      for (const base of new Set(snaps.map((s) => s.baseRef))) {
        const group = snaps.filter((s) => s.baseRef === base && !view.merged.has(s.key))
        const holdAll = (list: readonly PrSnapshot[]): void => {
          for (const snap of list) hold.add(snap.key)
        }
        // A merge outside the batch would move the base under its candidate, so every due PR of the base waits for the batch to end.
        if (openBatches().some((batch) => isBatchOf(batch, repo, base))) {
          holdAll(group)
          continue
        }
        const ended = folds()
        const standings = group.map((snap) => ({ snap, standing: snap.headSha === null ? 'batchable' : standingOf(ended, snap.repo, { number: snap.number, headSha: snap.headSha }).standing }))
        const of = (standing: string): PrSnapshot[] => standings.filter((s) => s.standing === standing).map((s) => s.snap)
        const batchable = of('batchable')
        holdAll(of('failed'))
        // A PR that already waited alone merges first; the rest form on a later pass, over the base it moved.
        if (of('solo').length > 0) {
          holdAll([...batchable, ...of('conflicted')])
          continue
        }
        const first = batchable[0]
        if (first === undefined || first.headSha === null) continue
        // A paused or frozen lane merges nothing anyway.
        if (laneHeld(view, first.repo)) {
          holdAll(group)
          continue
        }
        const queue = await readMergeQueue(gh, first.repo, base)
        // The queue tests each PR itself, so its PRs go to the queue path unchanged.
        if (queue === true) {
          for (const snap of group) hold.delete(snap.key)
          continue
        }
        holdAll(group)
        if (queue === null) {
          warn(`merge batch: the rules on ${first.repo} ${base} could not be read, so no batch forms and its PRs wait`)
          continue
        }
        const started = step(null, { type: 'pr-due', pr: { number: first.number, headSha: first.headSha }, optedIn: true, baseHasQueue: false, paused: false, openBatch: false }, options.now(), batchSettingsOf(view.state.policy.repos[repo]) ?? NO_CONFIG)
        if (!started.ok) continue
        const batch = await write({ id: `b-${options.newId().replace(/-/g, '').slice(0, 10)}`, repo: first.repo, base }, started.state)
        await advance(batch, view)
        // A batch that ended in the same pass (a conflict while its candidate was built) leaves its PRs to the next pass.
      }
    }
    return hold
  }

  return {
    memberSubjects: () => openBatches().flatMap((batch) => batch.state.prs.map((pr) => prKey(batch.repo, pr.number))),
    async run(state) {
      passPolicy = state.policy
      const open = openBatches()
      candidates.clear()
      for (const batch of open) noteCandidate(batch, batch.state)
      // docketship#4085: a probe's sha is matched like a candidate's; the probe of a batch that ended is forgotten.
      for (const [id, probe] of probes) {
        if (open.some((batch) => batch.id === id)) candidates.set(candidateKey(probe.repo, probe.candidateSha), id)
        else probes.delete(id)
      }
      // No repo batches and no batch is open: the lane runs exactly as it did before.
      if (open.length === 0 && !Object.values(state.policy.repos).some((policy) => batchSettingsOf(policy) !== null)) return new Set<SubjectKey>()
      const due = new Map<string, PrSnapshot[]>()
      for (const [repo, ranked] of dueCandidates({ rows: state.rows, prs: state.prs, automation: [...options.records()], policy: state.policy, autostartRepos: state.autostartRepos, now: options.now() }).byRepo) due.set(repo.toLowerCase(), ranked.map((r) => r.snap))
      const view: PassView = { state, due, merged: new Set() }
      for (const batch of open) await advance(batch, view)
      return plan(view)
    },
    commitChecked(repo, sha) {
      const id = candidates.get(candidateKey(repo, sha))
      if (id === undefined) return
      toRead.add(id)
      options.wake()
    },
  }
}
