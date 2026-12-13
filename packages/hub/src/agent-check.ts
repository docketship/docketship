// docketship#2260 (reqts/hub-automation.md, story 8): the hub asks the agent that holds a repo's checkout to run done-check or post-merge, and writes the automation records the bridge writes.
// Nothing calls this yet: the rules that send it are #2254 and #2259, behind the launch class lease. The command carries no command string (see `CheckSchema`).
import type { CheckReport } from '@docketship/contracts'
import { BadRequest, Conflict, NotFound, Timeout, Unavailable } from '@feathersjs/errors'
import { DONE_WHEN_CONTEXT, untrustedBodyValue } from '../../../src/core/done-when-line.ts'
import { looksDoneBackfillKey, looksDoneKey } from '../../../src/core/looks-done.ts'
import type { AutomationRecord } from '../../../src/core/model.ts'
import type { KeyValue, Leases } from '../../../src/state/state-store.ts'
import type { AgentLink, CheckPayload } from './agent-link.ts'
import type { CommitStatus } from './github-read/commit-statuses.ts'
import type { AutomationWriter } from './row-thread-verbs.ts'

/** The key a post-merge run claims in the shared store before it runs; it stays after a pass, so no run repeats the sha. */
export const verifyClaimKey = (repo: string, pr: number, sha: string): string => `verify:${repo.toLowerCase()}#${pr}@${sha}`

/** The bridge's post-merge claim lease: held 20 minutes, renewed every third of that while the run lives. */
const CLAIM_TTL_MS = 20 * 60_000
const CLAIM_RENEW_MS = CLAIM_TTL_MS / 3

/** docketship#4840: the key that says a merge sha's waiting runs have their one comment. */
const waitCommentKey = (repo: string, pr: number, sha: string): string => `${verifyClaimKey(repo, pr, sha)}:wait-comment`

/** docketship#4685: how long the hub waits for a batch-check reply. The agent's own limit is 50 minutes and the lane's `test_timeout` (45 minutes by default) drops the batch first; the commit statuses, not the reply, are the result. */
const BATCH_REPLY_MS = 55 * 60_000

export interface AgentCheckDeps {
  link: Pick<AgentLink, 'checkOn' | 'checkAbortOn' | 'serves'>
  /** The shared `automation` set's writer: the records land where every bridge and the hub's merged ledger read them. */
  automation: AutomationWriter
  /** The bridges' shared store, where `verifyClaimKey`'s lease lives. A post-merge run takes it as the bridge's does, so a bridge and the hub never run one merge sha together. Null: no lease. */
  claims: (Pick<KeyValue, 'get' | 'set' | 'delete'> & Leases) | null
  /** docketship#4643, #4780: whether `sha`, a merge of `repo`, is not deployed yet (`build-lacks.ts`). A post-merge run whose red items are all `post-deploy` records `waiting` while this answers true. Absent: every merge is taken to be deployed. */
  buildLacks?: (repo: string, sha: string) => Promise<boolean>
  newId: () => string
  now: () => Date
  /** Calls `tick` every `ms` until the returned function runs; the run renews its lease with it. */
  every: (ms: number, tick: () => void) => () => void
  /** Milliseconds the command waits for the agent's reply. Default: the link's own check timeout. */
  timeoutMs?: number
  /** docketship#4620: the newest commit status of each context on `sha`, on a credential that may read statuses. Absent: a lost post-merge reply is never proven. */
  commitStatuses?: (repo: string, sha: string) => Promise<readonly Pick<CommitStatus, 'context' | 'state' | 'createdAt'>[]>
  /** docketship#4840: posts a post-merge reply's `comment` on the merged PR; the agent's run posts none. Absent: the text is dropped. */
  commentOnPr?: (repo: string, pr: number, body: string) => Promise<void>
  warn?: (message: string) => void
  /** docketship#4331: the build this hub runs. A refusal record carries it, so a hub on another build reruns the refusal once, as its trust rule may differ. Absent: the record carries none. */
  buildId?: string
}

export interface AgentCheckInput extends CheckPayload {
  machineId: string
  /** The PR row's subject key, as the automation record's `threadId`. */
  subject: string
  /** docketship#4768: for a done-check, the Done-when the pick read, kept on the run's `done-check` records; the agent is not sent it. */
  doneWhen?: Record<string, string>
  /** docketship#175: a `looks-done` run of a story at the head of the default branch, not at a PR's merge commit. Kept on the story's `looks-done` records (key `backfill@<sha>`); the agent is not sent it, and `pr` carries the story number. */
  backfill?: boolean
}

export interface AgentCheck {
  /**
   * Sends the check to the agent and resolves with its report. The agent must name `check` in its hello (an older agent is refused before anything is written).
   * A post-merge run first takes the bridge's verify lease for the sha (Conflict when a run holds it or finished), and a start record (`null`, as the bridge writes it before a run) goes in before the send.
   * A post-merge report's `comment` goes on the PR after the record is written. A sha's `waiting` runs share one comment (docketship#4840); every other post-merge reply gets its own. A failed post warns and changes nothing else.
   * Outcomes:
   * - a report: post-merge records `ok` (green, the lease stays as `done`), `waiting` (only the owner's deploy is missing, or only `post-deploy` items are red and the hub's own build lacks the merge sha, the lease is freed; docketship#4415, docketship#4643), `unset-variable` with the items (a deployed merge whose red items all read a variable the runner lacks, the lease is freed; docketship#4797) or `failed` (red, the lease is freed); done-check records `done-check-finished` whether the run was green, red or had no items (docketship#4702), or `untrusted body` under `done-check` for a run that judged the body untrusted (docketship#3877);
   * - the agent's `invalid`, `not-found` or `conflict`: it ran nothing, so no `failed` is written and the lease is freed;
   * - a dropped connection or a timeout: the agent may still be running, so no `failed` is written and the lease is left to lapse, which keeps a second run off the sha. A post-merge run first asks `proven` since its start, and resolves with a passed report when that holds (docketship#4620);
   * - any other error (the run threw): `failed`, and the lease is freed.
   * The bridge's third-failure escalation (comment and `needs-decision` label) is not here: it needs GitHub writes the caller owns.
   */
  run(input: AgentCheckInput): Promise<CheckReport>
  /**
   * docketship#2855: tells the agent to abort the done-check run `input` names, for the caller whose own limit on the run fired. That caller has already written the run's `failed` record, so the run's late
   * `internal` reply writes none. A run that is not in flight, or an agent that does not serve `check-abort`, makes this a no-op. A failed send rejects; the run still ends on the agent's own limit.
   */
  abort(input: AgentCheckInput): Promise<void>
  /**
   * docketship#4620: `done-check` posts the `docketship/done-when` status from the agent before its reply goes back, so a lost reply can leave a passed post-merge run with no record.
   * True when the merge sha's newest such status is `success` and was created at or after `since`; the run is then recorded `ok` and the verify lease is kept as `done`.
   * False writes nothing. A failed status read or write rejects.
   */
  proven(run: PostMergeRun, since: string): Promise<boolean>
}

type PostMergeRun = Pick<AgentCheckInput, 'subject' | 'repo' | 'pr' | 'sha'>

/** GitHub's `created_at` has whole seconds, so a status posted in the start's own second counts. */
const atOrAfter = (createdAt: string, since: string): boolean => Date.parse(createdAt) >= Math.floor(Date.parse(since) / 1000) * 1000

export function createAgentCheck(deps: AgentCheckDeps): AgentCheck {
  const record = (subject: string, rule: Exclude<AgentCheckInput['check'], 'batch-check' | 'looks-done'> | 'done-check-finished', sha: string, value: string | null, extra: Pick<AutomationRecord, 'doneWhen' | 'unsetVariableItems'> = {}): Promise<void> =>
    deps.automation.record(deps.newId(), { threadId: subject, rule, key: sha, value, at: deps.now().toISOString(), ...extra })
  // A batch-check run writes no record (docketship#4685); `run` returns before it reaches a write.
  const write = (input: AgentCheckInput, value: string | null): Promise<void> => (input.check === 'batch-check' || input.check === 'looks-done' ? Promise.resolve() : record(input.subject, input.check, input.sha, value, input.check === 'done-check' && input.doneWhen !== undefined ? { doneWhen: input.doneWhen } : {}))
  const keepDone = async (key: string): Promise<void> => {
    if (deps.claims !== null) await deps.claims.set(key, { done: true, at: deps.now().toISOString() })
  }
  const proven: AgentCheck['proven'] = async (run, since) => {
    if (deps.commitStatuses === undefined) return false
    const passed = (await deps.commitStatuses(run.repo, run.sha)).some((s) => s.context === DONE_WHEN_CONTEXT && s.state === 'success' && s.createdAt !== null && atOrAfter(s.createdAt, since))
    if (!passed) return false
    await record(run.subject, 'post-merge', run.sha, 'ok')
    await keepDone(verifyClaimKey(run.repo, run.pr, run.sha))
    return true
  }
  // docketship#4840: the hub sends a waiting run again with no limit on the count, so only the first waiting run of a sha is commented. The mark follows the post, so a failed post is tried again.
  const postComment = async (input: AgentCheckInput, comment: string, waiting: boolean): Promise<void> => {
    if (deps.commentOnPr === undefined) return
    const mark = waiting && deps.claims !== null ? { claims: deps.claims, key: waitCommentKey(input.repo, input.pr, input.sha) } : null
    try {
      if (mark !== null && (await mark.claims.get(mark.key)) !== undefined) return
      await deps.commentOnPr(input.repo, input.pr, comment)
      if (mark !== null) await mark.claims.set(mark.key, { at: deps.now().toISOString() })
    } catch (error) {
      deps.warn?.(`hub check: post-merge ${input.repo}#${input.pr}: the run's comment was not posted: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const runKey = (input: AgentCheckInput): string => `${input.subject}|${input.check}|${input.sha}`
  /** The runs waiting on an agent's reply, and those among them that were aborted. */
  const inFlight = new Set<string>()
  const aborted = new Set<string>()
  const checker: Pick<AgentCheck, 'run'> = {
    async run(input) {
      if (!deps.link.serves(input.machineId, 'check')) throw new BadRequest(`The agent of machine ${input.machineId} does not serve the check command`)
      // docketship#4685: a batch has no PR row, no verify lease and no automation record; the agent posts one commit status per `checks.batch` name and the lane reads those on the candidate sha.
      if (input.check === 'batch-check') {
        const reply = await deps.link.checkOn(input.machineId, { check: input.check, repo: input.repo, pr: input.pr, sha: input.sha }, deps.timeoutMs ?? BATCH_REPLY_MS)
        if (reply.check === undefined) throw new Error(`the agent of ${input.machineId} replied to the batch check without a report`)
        return reply.check
      }
      // docketship#167: a story's dry run at a merge commit. It takes no verify lease (it proves nothing about the merge) and writes the story's own `looks-done` records: `null` at the start, then the outcome.
      // A reply that never arrives (a dropped connection or a timeout) records `failed`: the dry run is once for each story and merge, so the pass does not send it again.
      if (input.check === 'looks-done') {
        if (input.story === undefined) throw new BadRequest('A looks-done check names the story to dry-run')
        const story = `story:${input.repo}#${input.story}`
        const key = input.backfill === true ? looksDoneBackfillKey(input.sha) : looksDoneKey(input.pr, input.sha)
        const note = (value: string | null): Promise<void> => deps.automation.record(deps.newId(), { threadId: story, rule: 'looks-done', key, value, at: deps.now().toISOString() })
        await note(null)
        let reply: Awaited<ReturnType<AgentLink['checkOn']>>
        try {
          reply = await deps.link.checkOn(input.machineId, { check: input.check, repo: input.repo, pr: input.pr, sha: input.sha, story: input.story, ...(input.project === undefined ? {} : { project: input.project }) }, deps.timeoutMs)
        } catch (error) {
          await note('failed')
          throw error
        }
        if (reply.check === undefined) {
          await note('failed')
          throw new Error(`the agent of ${input.machineId} replied to the looks-done check without a report`)
        }
        return reply.check
      }
      const postMerge = input.check === 'post-merge'
      const key = verifyClaimKey(input.repo, input.pr, input.sha)
      const holder = postMerge ? deps.newId() : ''
      const claims = postMerge ? deps.claims : null
      if (claims !== null) {
        if ((await claims.get(key)) !== undefined) throw new Conflict(`A check of ${input.repo}#${input.pr} at ${input.sha.slice(0, 7)} is running or finished`)
        if (!(await claims.claimLease(key, holder, CLAIM_TTL_MS))) throw new Conflict(`A check of ${input.repo}#${input.pr} at ${input.sha.slice(0, 7)} is running`)
      }
      const free = async (): Promise<void> => {
        if (claims !== null) await claims.delete(key)
      }
      const stopRenewing = claims === null ? () => undefined : deps.every(CLAIM_RENEW_MS, () => void claims.renewLease(key, holder, CLAIM_TTL_MS).catch(() => false))
      const startedAt = deps.now().toISOString()
      let report: CheckReport | undefined
      try {
        await write(input, null)
        const reply = await deps.link.checkOn(input.machineId, { check: input.check, repo: input.repo, pr: input.pr, sha: input.sha, ...(input.project === undefined ? {} : { project: input.project }) }, deps.timeoutMs)
        report = reply.check
        if (report === undefined) throw new Error(`the agent of ${input.machineId} replied to the check without a report`)
      } catch (error) {
        stopRenewing()
        if (error instanceof Unavailable || error instanceof Timeout) {
          const passed = postMerge && await proven(input, startedAt).catch((readError: unknown) => {
            deps.warn?.(`hub check: post-merge ${input.repo}#${input.pr}: the lost run's status was not read: ${readError instanceof Error ? readError.message : String(readError)}`)
            return false
          })
          if (!passed) throw error
          return { passed: true, code: 0, sha: input.sha, description: `the reply was lost; the ${DONE_WHEN_CONTEXT} status passed`, comment: null, closingIssueNumbers: [] }
        }
        if (error instanceof BadRequest || error instanceof NotFound || error instanceof Conflict) {
          await free()
          throw error
        }
        // The caller that aborted the run wrote its `failed` record when its limit fired (docketship#2855).
        if (!aborted.has(runKey(input))) await write(input, 'failed')
        await free()
        throw error
      }
      stopRenewing()
      // docketship#4702: the merge lane merges no head until its done-check reports back; a red or an item-less run reports back too.
      // docketship#3877: `untrusted body` is that record for a run that refused the body, and what a trusted login's later body edit earns a rerun against. docketship#4331: its build stamp is what a hub on another build reruns against.
      if (!postMerge) await (report.untrusted === true ? write(input, untrustedBodyValue(deps.buildId)) : record(input.subject, 'done-check-finished', input.sha, null))
      if (postMerge) {
        const finished = report.passed || report.noItems === true
        // docketship#4643, #4780: a merge deploys minutes after it lands; a red `post-deploy` item before then is the deploy, not a failure. A probe that throws reads as a deployed merge.
        const unbuilt = !report.passed && report.noItems !== true && report.awaitsDeploy !== true && report.postDeployOnly === true && deps.buildLacks !== undefined && (await deps.buildLacks(input.repo, input.sha).catch(() => false))
        const waiting = report.awaitsDeploy === true || unbuilt
        // docketship#4797: once the merge is deployed, another run reads the same unset variable.
        const outcome = report.noItems === true ? 'none' : report.passed ? 'ok' : waiting ? 'waiting' : report.unsetVariableItems !== undefined ? 'unset-variable' : 'failed'
        if (outcome === 'unset-variable') await record(input.subject, 'post-merge', input.sha, outcome, { unsetVariableItems: report.unsetVariableItems })
        else await write(input, outcome)
        if (claims !== null) {
          if (finished) await keepDone(key)
          else await free()
        }
        if (report.comment !== null) await postComment(input, report.comment, outcome === 'waiting')
      }
      return report
    },
  }
  return {
    proven,
    async run(input) {
      const key = runKey(input)
      inFlight.add(key)
      try {
        return await checker.run(input)
      } finally {
        inFlight.delete(key)
        aborted.delete(key)
      }
    },
    async abort(input) {
      const key = runKey(input)
      if (input.check === 'post-merge' || !inFlight.has(key)) return
      aborted.add(key)
      if (!deps.link.serves(input.machineId, 'check-abort')) return
      await deps.link.checkAbortOn(input.machineId, { repo: input.repo, pr: input.pr, sha: input.sha })
    },
  }
}
