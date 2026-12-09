// #2228: the thread-control verbs of `rows/{id}` (reply, resume, stop, settle, open). Each finds the row's current thread and sends the agent link's
// existing command for it (message, interrupt, settle, open) to the agent that holds the thread; each answers with the row as it stands after the action.
// The bridge's `src/app/actions.ts` (:177-183, 290-295, 336-392) is the behaviour reference.
import { isProviderDisabled } from './provider-disabled.js'
import { randomUUID } from 'node:crypto'
import type { ModelSelectionSchema } from '@docketship/contracts'
import { BadRequest, Conflict, NotFound, Timeout, Unavailable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type RepoPolicy } from '../../../src/core/model.ts'
import { jamesStep, mergeHoldAsked } from '../../../src/core/present.ts'
import { rebaseHeldText, rebaseText } from '../../../src/core/rebase-text.ts'
import { isLiveRun } from '../../../src/core/model.ts'
import { activeRun, resumeMessage } from '../../../src/core/work.ts'
import { currentThreadIdOf } from './rows/page-rows.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'
import type { Viewer } from '../../../src/core/addressee.ts'
import type { RetireCandidate, StopWakesPr, ThreadVerb } from './agent-link.ts'
import type { HeldThread } from './thread-store.ts'
import { ownerName } from '../../../src/core/owner.ts'
import { ownerStepVerb } from '../../../src/core/option-binding.ts'
import { readPrFiles } from './pr-files.ts'
import { hunkExcerpt, lineCommentFields, lineCommentMessage } from '../../../src/core/diff-hunk.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { z } from 'zod'

type ModelSelection = z.infer<typeof ModelSelectionSchema>

/** Where `stop` writes its `stop-request` record: the shared `automation` set, which every bridge reads through the merged ledger. */
export interface AutomationWriter {
  record(id: string, record: AutomationRecord): Promise<void>
  /** `record` is the record `id` holds, for a writer that did not record it itself (a runner started after a hub restart); a writer with no record for `id` throws. */
  mark(id: string, status: 'sent' | 'dropped', record?: AutomationRecord): Promise<void>
  /** The records whose status is `pending`, read from the index the writers keep (src/state/pending-index.ts), not from the whole set. Absent on a writer with no index. */
  pending?(): Promise<AutomationRecord[]>
}

export interface RowThreadVerbDeps {
  /** The row after the action: the rows service's `get`, which takes the percent-encoded key. */
  get(id: string): Promise<PageRow>
  threads: {
    get(threadId: string): Promise<HeldThread | undefined>
    /** Whether the agent of `machineId` named `kind` in its hello's `commandKinds`. Absent: the dismissal below is not sent (an agent that predates `dismiss-question` would refuse it). */
    serves?(machineId: string, kind: string): boolean
    /** #2687: opens the thread on the machine at the viewer's address. Absent: `open` goes to the holder's agent. */
    openFrom?(threadId: string, viewerAddress: string | undefined): Promise<unknown>
    command(threadId: string, verb: ThreadVerb, text?: string, modelSelection?: ModelSelection, candidates?: readonly RetireCandidate[], pr?: StopWakesPr, rule?: string): Promise<{ dismiss?: string[] | undefined; notes?: string[] | undefined; archived?: boolean | undefined }>
  }
  /** The stop-request record's writer. Without one, `stop` interrupts and writes no record. */
  automation?: AutomationWriter
  /**
   * The model a follow-up message to a thread runs with; undefined leaves the thread on its model. `sent` records the pick as the model sent; the caller calls it after the agent accepts the message (#2472). The bridge's selector (`createFollowUpModel`) needs the
   * model table and T3 reads the hub does not hold, so the hub only passes a pick through. The hub's own selection arrives with launch routing (#2231).
   */
  followUpModel?: (threadId: string) => Promise<FollowUpPick | undefined>
  /** Who is looking; the login goes on the stop-request record, and no login writes none, as the bridge's `actor`. */
  viewer?: () => Promise<Viewer | null> | Viewer | null
  /** docketship#4104: the hub's `gh` login, for the one pulls/files read a line comment makes. Absent: the comment goes with no hunk. */
  gh?: Pick<GitHubPort, 'run'>
  /** Where a failed hunk read is reported. Default: nowhere. */
  log?: (message: string) => void
  /** The per-repo policy, for the "step marked done" read of Resume. */
  policy?: () => { repos: Record<string, RepoPolicy> }
  newId?: () => string
  now: () => Date
}

const recordId = (params: Params): string => {
  const id: unknown = 'recordId' in params ? params.recordId : undefined
  if (typeof id !== 'string' || id === '') throw new BadRequest('This method needs a row id: POST /api/rows/{id}:<verb>')
  return id
}

/** The verbs this block adds to `rows`; `app.ts` lists them in `COMMAND_VERBS` so `allowCommands` gates each. */
export const ROW_THREAD_VERBS: readonly string[] = ['reply', 'resolve-conflict', 'comment-line', 'resume', 'stop', 'settle', 'open']

/** A follow-up pick: the model to send and the call that records it as sent. */
interface FollowUpPick {
  modelSelection: ModelSelection
  sent(): void
}

/** A message to the thread with the follow-up pick; a pick that throws leaves the thread on its model, and a message the agent fails records no sent model (#2472). `rows/{id}:approve` and `:merge` (#2230) send their "the owner did X" resume through it. */
export const sendFollowUp = async (deps: Pick<RowThreadVerbDeps, 'threads' | 'followUpModel'>, threadId: string, text: string): Promise<void> => {
  let pick: FollowUpPick | undefined
  try {
    pick = await deps.followUpModel?.(threadId)
  } catch {
    pick = undefined
  }
  if (pick === undefined) {
    await deps.threads.command(threadId, 'message', text)
    return
  }
  try {
    await deps.threads.command(threadId, 'message', text, pick.modelSelection)
  } catch (error) {
    // The owner, 2026-11-15: the selector picks from the hub's provider list, and T3 refuses a provider instance its project has disabled, which failed the whole reply. The message goes again on the thread's own model, and the pick is not recorded.
    if (!isProviderDisabled(error)) throw error
    await deps.threads.command(threadId, 'message', text)
    return
  }
  pick.sent()
}

/**
 * docketship#2713: T3 queues an interrupt or a message behind a question the thread has open and never starts it, so Stop and Dismiss on such a row failed (#2454, #2436). Dismisses the open question with the
 * `dismiss-question` command (T3's `thread.user-input.dismiss`, docketship#2685) and answers whether it did. The dismissal carries no answer. A thread with no open question, an agent that does not serve the
 * command, or a thread the hub does not hold sends nothing and answers false.
 */
export const dismissOpenQuestion = async (deps: Pick<RowThreadVerbDeps, 'threads'>, threadId: string, held?: HeldThread): Promise<boolean> => {
  const thread = held ?? (await deps.threads.get(threadId))
  if (thread === undefined || thread.openUserInput === null) return false
  if (deps.threads.serves?.(thread.machineId, 'dismiss-question') !== true) return false
  await deps.threads.command(threadId, 'dismiss-question')
  return true
}

const LineCommentSchema = z.strictObject(lineCommentFields)

export const createRowThreadVerbs = (deps: RowThreadVerbDeps) => {
  const newId = deps.newId ?? randomUUID

  /**
   * The row and the id of its current thread; a row with none is a Conflict, as the bridge's 409. `toAsker` (Reply, Open): a story row of an attempt group that asks the owner names the asking attempt's
   * thread in `presentation.replyTo`, and that thread wins over the row's own, which `groupWork` may take from a working sibling (docketship#4210).
   */
  const target = async (params: Params, verb: string, toAsker = false): Promise<{ row: PageRow; threadId: string }> => {
    const row = await deps.get(recordId(params))
    const threadId = (toAsker ? row.presentation.replyTo?.threadId : undefined) ?? currentThreadIdOf(row)
    if (threadId === null) throw new Conflict(row.kind === 'pr' ? `No thread on this PR (${row.key}) to ${verb}` : `No thread on ${row.key} to ${verb}`)
    return { row, threadId }
  }

  const followUp = (threadId: string, text: string): Promise<void> => sendFollowUp(deps, threadId, text)

  /** Interrupts the thread's active run, after its open question, and records who asked against that run. */
  const stopThread = async (threadId: string): Promise<void> => {
    const held = await deps.threads.get(threadId)
    if (held === undefined) throw new NotFound(`No thread ${threadId}`)
    const run = activeRun({ runs: held.runs } as Parameters<typeof activeRun>[0])
    if (run === null) throw new Conflict(`Thread ${threadId} has no run to stop`)
    if (run.runId === null) throw new Conflict(`Thread ${threadId} run ${run.ordinal} has no run id to interrupt`)
    // docketship#2713: an open question would hold the interrupt, so it is dismissed first. A failed dismissal stops the Stop before it records a stop-request.
    await dismissOpenQuestion(deps, threadId, held)
    const login = (await deps.viewer?.())?.login ?? undefined
    const id = newId()
    // Record the viewer against the exact run before interrupting: settlement can race the response.
    const writes = login !== undefined && deps.automation !== undefined
    const request: AutomationRecord = { threadId, rule: 'stop-request', key: run.runId, value: login ?? null, at: deps.now().toISOString(), status: 'pending' }
    if (writes) await deps.automation?.record(id, request)
    try {
      await deps.threads.command(threadId, 'interrupt')
    } catch (error) {
      // As the bridge: a failure the interrupt definitely did not survive (T3 rejected it, the agent refused it or was not connected) drops the record. A timeout, or a socket that closed before
      // the reply, leaves the outcome unknown, so the run may still have been interrupted and the record keeps its attribution.
      const unknown = error instanceof Timeout || (error instanceof Unavailable && error.message.startsWith('The agent disconnected before it replied'))
      if (writes && !unknown) await deps.automation?.mark(id, 'dropped', request)
      throw error
    }
    if (writes) await deps.automation?.mark(id, 'sent', request)
  }

  /** docketship#4101: Stop on a story with an attempt group interrupts every attempt whose thread holds a run. One that fails does not keep the others running; the first failure is the answer. */
  const stopAttempts = async (row: PageRow): Promise<void> => {
    const running: string[] = []
    for (const { threadId } of row.attempts ?? []) {
      const held = await deps.threads.get(threadId)
      if (held !== undefined && held.runs.some((r) => isLiveRun(r.status))) running.push(threadId)
    }
    if (running.length === 0) throw new Conflict(`No attempt on ${row.key} has a run to stop`)
    const failed = (await Promise.allSettled(running.map(stopThread))).find((result) => result.status === 'rejected')
    if (failed !== undefined) throw failed.reason
  }

  /** The commented file's patch from the PR's changed files (docketship#4216: every page, ending on the one that holds the file); null when the read fails or the PR does not list the file. A failed read is logged and the comment still goes. */
  const patchOf = async (row: PageRow, path: string): Promise<string | null> => {
    if (deps.gh === undefined) return null
    try {
      return (await readPrFiles(deps.gh, row.repo, row.number, path)).find((file) => file.filename === path)?.patch ?? null
    } catch (error) {
      deps.log?.(`comment-line: could not read the diff of ${row.key} (${error instanceof Error ? error.message : String(error)}); sending the comment with no hunk`)
      return null
    }
  }

  return {
    async reply(data: unknown, params: Params): Promise<PageRow> {
      const text: unknown = typeof data === 'object' && data !== null && 'text' in data ? data.text : undefined
      if (typeof text !== 'string' || text.trim() === '') throw new BadRequest('reply needs a text with a non-blank character')
      const { row, threadId } = await target(params, 'reply to', true)
      // A reply that is only an owner-step word ("Ready", "Approve") asks the thread for a step it cannot take; the row's own button does it.
      const step = ownerStepVerb(text)
      if (step !== null && row.presentation.actions.some((a) => a.op === step)) throw new BadRequest(`"${text.trim()}" is a step only the owner can take. Press ${step} on ${row.key} instead of replying.`)
      await followUp(threadId, text)
      return deps.get(encodeURIComponent(row.key))
    },

    /** docketship#3456: the owner's one-press version of the hub's conflict nudge: send the row's thread the rebase, resolve and force-push instruction. */
    async 'resolve-conflict'(_data: unknown, params: Params): Promise<PageRow> {
      const { row, threadId } = await target(params, 'resolve conflict on')
      const facts = row.state.facts
      if (facts.kind !== 'red' || !facts.why.includes('conflict')) throw new Conflict(`${row.key} does not conflict with its base`)
      const base = facts.base
      if (base === null || base === undefined) throw new Conflict(`The PR at ${row.key} names no base branch to rebase onto`)
      await followUp(threadId, mergeHoldAsked(row.state) ? rebaseHeldText(base) : rebaseText(base))
      return deps.get(encodeURIComponent(row.key))
    },

    /** docketship#4104: one comment on one diff line of a PR row, sent to the PR's thread as `path:line`, up to 5 lines of the hunk and the text. It posts nothing to GitHub. */
    async 'comment-line'(data: unknown, params: Params): Promise<PageRow> {
      const parsed = LineCommentSchema.safeParse(data)
      if (!parsed.success) throw new BadRequest(`comment-line needs ${parsed.error.issues[0]?.path.join('.') || 'a body'}: ${parsed.error.issues[0]?.message ?? 'invalid'}`)
      const { row, threadId } = await target(params, 'comment on')
      if (row.kind !== 'pr') throw new BadRequest(`comment-line works on a PR row; ${row.key} is not one`)
      const patch = await patchOf(row, parsed.data.path)
      await followUp(threadId, lineCommentMessage(parsed.data, patch === null ? [] : hunkExcerpt(patch, parsed.data.line, parsed.data.side)))
      return deps.get(encodeURIComponent(row.key))
    },

    async resume(_data: unknown, params: Params): Promise<PageRow> {
      const { row, threadId } = await target(params, 'resume')
      const state = row.state
      const ending = state.kind === 'busy' && state.work.kind === 'ended' ? state.work.ending : null
      let text: string
      if (ending?.kind === 'question-cancelled') {
        // docketship#822: T3 cancelled the thread's question; the press sends it back with the question text.
        text = resumeMessage(ending.text)
      } else if (row.kind !== 'pr' && jamesStep(state, deps.policy?.().repos[row.repo.toLowerCase()] ?? DEFAULT_REPO_POLICY, { kind: row.kind, number: row.number, closesIssue: false })?.kind === 'done') {
        // The thread asked the owner for a step and the owner marked it done. A PR row is left out: whether it closes an issue decides the step there, and the hub reads no PR facts here.
        text = ownerName() + ' marked the requested step done. Continue the story.'
      } else {
        throw new Conflict(`${row.key} has no cancelled question to resume`)
      }
      await followUp(threadId, text)
      return deps.get(encodeURIComponent(row.key))
    },

    async stop(_data: unknown, params: Params): Promise<PageRow> {
      const { row, threadId } = await target(params, 'stop')
      if (row.attempts === undefined) await stopThread(threadId)
      else await stopAttempts(row)
      return deps.get(encodeURIComponent(row.key))
    },

    async settle(_data: unknown, params: Params): Promise<PageRow> {
      // The agent's settle applies the archive rule with `parked` and `launched`, which the link adds to the command.
      const { row, threadId } = await target(params, 'settle')
      await deps.threads.command(threadId, 'settle')
      // As the bridge's `settleRowThread`: a `settle-row` record after the settle, so a bridge's `reconcileArchives` retries an archive the agent could not finish.
      await deps.automation?.record(newId(), { threadId, rule: 'settle-row', key: null, value: null, at: deps.now().toISOString(), status: 'sent' })
      return deps.get(encodeURIComponent(row.key))
    },

    async open(_data: unknown, params: Params): Promise<PageRow> {
      const { row, threadId } = await target(params, 'open', true)
      const viewerAddress: unknown = 'clientAddress' in params ? params.clientAddress : undefined
      if (deps.threads.openFrom === undefined) await deps.threads.command(threadId, 'open')
      else await deps.threads.openFrom(threadId, typeof viewerAddress === 'string' ? viewerAddress : undefined)
      return deps.get(encodeURIComponent(row.key))
    },
  }
}
