// docketship#2231: the launch verbs of `rows/{id}`: start, start-new, start-now, retry, answer, answer-with-text, review, define, repro, verify, unblock, fix, thread-on-this, discuss, and approve on a launch step.
// Each sends the agent link's `launch` command to the machine the page picked (`environmentId`, mapped to a `machineId` by the agents' `hello`) and answers with the row after the action.
// The decisions are the bridge's own code with the hub's sources injected: `admit` (src/core/admit.ts) on a row derived afresh, the thread cap (`runningThreadCount`, `localThreadCap`),
// the shared start queue and its `start-queue:claim:<key>` lease (src/launch/shared-start-queue.ts), the per-press effect claim (src/state/effect-claims.ts), the brief builders
// (src/launch/runners.ts, src/templates/briefs.ts), the model checks (`validateModelSelection`) and the disabled-provider retry (`retryOnDisabledInstance`, `fallbackSelections`).
// The agent does the machine-local half: the worktree, the thread marker and the T3 project (`packages/agent/src/commands.ts`).
import { serviceSchemas } from './schemas.ts'
import { attemptGeneration, attemptNames, attemptOf, attemptSubject, type AttemptLaunch } from '../../../src/core/attempt-launch.ts'
import { storedDecisionOf } from '../../../src/core/attempt-group.ts'
import { relaunchInstanceOf } from '../../../src/launch/quota.ts'
import { laneOfInstance } from '../../../src/model-select/quota.ts'
import { BadRequest, Conflict, Forbidden, GeneralError, NotFound, Timeout, Unavailable } from '@feathersjs/errors'
import { nothingLaunched } from './launch-refusal.ts'
import type { Params } from '@feathersjs/feathers'
import type { ModelSelectionSchema, ReplyResultSchema } from '@docketship/contracts'
import type { z } from 'zod'
import { settingsFor, validateModelSelection, type ProviderInstance, type ThreadSettings } from '../../../src/config/config.ts'
import { admit } from '../../../src/core/admit.ts'
import { parseActionRequest, type ActionBody } from '../../../src/core/action-request.ts'
import type { LaunchOp } from '../../../src/core/action-spec.ts'
import { threadIdFor } from '../../../src/core/work.ts'
import { threadTitleFor } from '../../../src/core/thread-title.ts'
import { disabledProviderInstance, T3Error } from '../../../src/t3/errors.ts'
import { threadUrl } from '../../../src/t3/thread-index.ts'
import { configBlockOf } from '../../../src/core/config-block.ts'
import { sandboxApplies, sandboxOf } from '../../../src/core/thread-container.ts'
import { DEFAULT_REPO_POLICY, type ActionOp, type GithubSnapshot, type LaunchRecord, type LedgerSnapshot, type PolicySnapshot } from '../../../src/core/model.ts'
import { threadMessage, type History } from '../../../src/templates/context-bundle.ts'
import type { ModelPolicyResult } from '../../../src/config/model-policy.ts'
import { ANY_ACCOUNT } from '../../../src/model-select/lane.ts'
import { pickLaunchModel } from '../../../src/launch/model-pick.ts'
import { budgetStoriesOf, describeHit, type StoryBudget } from '../../../src/budget/story-budget.ts'
import { FULL_PROFILE, profileFor } from '../../../src/core/provider-profile.ts'
import { errorFixTarget, fixTarget } from '../../../src/launch/fix-thread.ts'
import { parseIssueUrl } from '../../../src/github-writes/issue-ref.ts'
import { instanceOnMachine, type AccountSourceRow } from './machine-instance.ts'
import { FOCUS_WAIT, ISSUE_BOUND_OPS } from './app-helpers.ts'
import { isMissingDoneWhen } from '../../../src/launch/autostart.ts'
import { rowLogSubjectOf } from './rows/row-log.ts'
import { LAUNCH_SPEC, type SpecOp } from '../../../src/launch/launch-spec.ts'

/** docketship#2288: the repo's cleanup thread launches through the same path as a Start; it has no button, so no `LaunchOp`. It names its branch `cleanup/...`, opens a thread beside the row's own and is not brought forward. */
const CLEANUP_SPEC = { branchPrefix: 'cleanup', newThread: true, focus: false } as const
/** docketship#4855: a lesson's promote thread has no row and no button, so no `LaunchOp`. Its branch is the lesson's own (`PromoteThreadPlan.branch`). */
const PROMOTE_SPEC = { branchPrefix: 'lesson', newThread: true, focus: false } as const
type LaunchKindOp = SpecOp | 'cleanup' | 'promote'
/** What a launch carries beyond its op: the cleanup thread's covered stories, `onRecorded`, called once the launch record is written and before the agent is told, and `instanceId`, the provider instance automation's rule picked (docketship#3804; in-process only, a page press cannot set it). */
interface LaunchExtra { /** docketship#5006: this launch already moved off a machine that dropped before the send; it does so once. */ failedOver?: true; /** docketship#4855: the lesson a promote thread is for. */ promote?: PromoteThreadPlan; /** docketship#4108: the sandbox a Retry repeats, read from the failed launch record's args; absent, the repo's policy is read. */ sandbox?: 'none' | 'container'; cleanup?: readonly CleanupRow[]; onRecorded?: () => void; instanceId?: string; /** docketship#3835: the escalated Fix's brief addendum (in-process only). Its presence runs the Fix on `escalationModel` and appends this text to the Fix brief. */ escalation?: string; /** docketship#3866: the launch runner's Fix pick on a row whose thread has ended and is not settled. An ended thread on the branch gets no message from a launch, so only a running one answers it. */ pastEndedThread?: boolean; /** docketship#4101: this launch is one attempt of a group: its own subject, branch, worktree and brief, and the record's `args.attempt`. */ attempt?: Pick<AttemptLaunch, 'group' | 'story' | 'index' | 'count' | 'startedAt'> & { /** docketship#4211: which group of the story this is; a later group names its branches `-g<generation>-a<index>`. */ generation?: number } }
const specOf = (op: LaunchKindOp): { branchPrefix: string | null; newThread: boolean; focus: boolean } => (op === 'cleanup' ? CLEANUP_SPEC : op === 'promote' ? PROMOTE_SPEC : LAUNCH_SPEC[op])
import { CLEANUP_TARGET, fixBrief, policyFor, withBundle } from '../../../src/launch/runners.ts'
import type { CleanupRow } from '../../../src/launch/autostart.ts'
import { DEFAULT_MAX_THREADS } from '../../../src/launch/start-queue.ts'
import { LAUNCH_VISIBLE_MS, runningNow, type LaunchingEntry, type RunningView } from './launch-running.ts'
import { localThreadCap } from '../../../src/limits/effective.ts'
import { ANSWER_FOOTER } from '../../../src/launch/runners.ts'
import { retargetNode } from '../../../src/templates/templates.ts'
import type { AuditLaunchPlan } from './audit-launch.ts'
import type { PromoteThreadPlan } from './lesson-auto-promote.ts'
import { answerMessage, approveMessage, cleanupMessage, defineMessage, discussMessage, firstMessage, promoteLessonMessage, reproMessage, reviewMessage, unblockMessage, verifyMessage } from '../../../src/templates/briefs.ts'
import { SharedLaunchSchema } from '../../../src/launch/shared-ledger.ts'
import { fallbackSelections, retryOnDisabledInstance } from '../../../src/t3/provider-fallback.ts'
import type { SelectedModel } from '../../../src/model-select/types.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { actionTargetOfRow, type ActionTarget } from './rows/action-target.ts'
import { currentThreadIdOf } from './rows/page-rows.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'
import { repoOf } from '../../../src/templates/template-source.ts'
import type { TemplateSource } from '../../../src/templates/template-source.ts'
import type { StarterDeps, StartOverrides } from '../../../src/launch/start.ts'
import { worktreeNames } from '../../../src/launch/worktree.ts'
import { jamesStep } from '../../../src/core/present.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { LaunchPayload, ThreadVerb } from './agent-link.ts'
import type { RowWrites } from './row-writes.ts'
import type { RowRoleGate } from './row-github-verbs.ts'
import { AgentDisconnected, AgentNotConnected, lostOnTheLink, unknownOutcome } from './agent-command-error.ts'
import { machineReadings, noRoomReason, pickDetail, pickLaunchMachine, type MachineCandidate } from './launch-machine.ts'
import { ownerName } from '../../../src/core/owner.ts'
import { ownRepo } from '../../../src/core/own-repo.ts'
import { BRIEF_LESSON_LIMIT, lessonQuery } from '../../../src/core/lesson-index.ts'
import type { LessonStore } from '../../../src/ports/lesson-store.ts'

type ReplyResult = z.infer<typeof ReplyResultSchema>
type WireModel = z.infer<typeof ModelSelectionSchema>

/** The verbs this block adds to `rows`; `app.ts` lists them in `COMMAND_VERBS` so `allowCommands` gates each. `approve` is also a GitHub verb: the label step is #2230's, a launch step is this block's. */
export const ROW_LAUNCH_VERBS: readonly string[] = ['start', 'start-attempts', 'relaunch-attempt', 'start-new', 'start-now', 'retry', 'answer', 'answer-with-text', 'review', 'define', 'repro', 'verify', 'unblock', 'fix', 'thread-on-this', 'discuss']

/** What `HubOptions.launch` carries: the machine the page's local environment maps to, and the slice of the bridge's config the launch path reads. */
export interface LaunchOptions {
  /** docketship#2315: the build id this hub runs. A launch the hub records as failed carries it, so a hub of another build retries an `internal` failure once. Absent: no build id is recorded. */
  buildId?: string
  /** The `machineId` that runs a launch whose `environmentId` is `local`, and the fallback of an `auto` or absent one when no machine qualifies. */
  defaultMachine: string
  /** The connected machines that track `repo`, with their reported load, running threads and limits. A launch whose `environmentId` is absent or `auto` runs on the one with the lowest CPU busy share (load per core when its agent reports none) that has room (`pickLaunchMachine`). Absent: it runs on `defaultMachine`. */
  autoMachines?: (repo: string) => Promise<MachineCandidate[]>
  /** docketship#2877: called with the machine of each launch the hub sent, so the machine's pending starts count as load until its own load average shows them. */
  onLaunched?: (machine: string) => void
  /** docketship#3802: the usage accounts with the machines and T3 instances that read each (`GET /api/runway` `accounts[].sources`). A launch onto a machine other than the default one sends that machine's instance for the picked instance's account. Absent: the picked id is sent. */
  accountSources?: () => Promise<readonly AccountSourceRow[]>
  /** docketship#3802: the config `environments[].instanceMap` of a machine (picked id to that machine's id), the fallback when the account sources hold no counterpart. */
  instanceMaps?: (machine: string) => Record<string, string> | undefined
  config: {
    default: ThreadSettings
    projects: Record<string, ThreadSettings>
    providers: ProviderInstance[]
    /** The most threads running at once across the machines the hub knows; a Start over it queues. Default 4, as the bridge. */
    maxThreads?: number | undefined
  }
  /** docketship#2288: the thread cap the launch verbs queue against, the stored limits the launch runner reads (`localThreadCap` over `effectiveLimits`). Absent: `config.maxThreads`. */
  threadCap?: (scope: { repo: string; machine?: string }) => number | Promise<number>
  /** docketship#2288: true while the hub may still launch on its own (it holds `automation:owner:launch`). An autostart launch asks it right before the agent command and stops with a Conflict when it answers false. Absent: always. */
  mayAutostart?: () => Promise<boolean>
  /** The model selector the bridge's autostart runs (`StarterDeps.modelSelect`): picks the model of an Auto launch and of a follow-up. Absent: neither runs it. */
  modelSelect?: StarterDeps['modelSelect']
  /** docketship#3835: the model of the escalated Fix (`modelSelect.escalation`, else the table's strongest Claude cell). Absent: an escalated Fix runs on the model the launch picked. */
  escalationModel?: () => SelectedModel | Promise<SelectedModel>
  /** docketship#2292: how long the hub waits for a launched thread to be listed before it brings the thread forward. Default: the bridge's `FOCUS_WAIT` (5 s, polled every 250 ms). */
  focusWait?: { timeoutMs: number; intervalMs: number }
  /** docketship#2292: the runner a Start runs on and why (the bridge's `route`); the answer names both. Absent: `local`, "no router configured". */
  route?: (repo: string) => Promise<{ runner: 'local'; reason: string }>
  /** docketship#2292: told the repo of every launch that went out or found a live thread, so the hub reads it again (the bridge's `events.storyChanged(repo)`). Default: `refreshRepo` on the hub's GitHub reader. */
  storyChanged?: (repo: string) => void
  /** docketship#2292: each story's launch, turn and hour budget (the bridge's `storyBudget`). A press the owner makes opens a new window; an autostart past the budget is refused. Absent: no budget. */
  storyBudget?: StoryBudget
  /** docketship#2292: the model the repo's registry entry names (the bridge's `modelPolicy`, here keyed by repo). Absent: no policy rung. */
  modelPolicy?: (repo: string) => Promise<ModelPolicyResult>
  /** docketship#2474: the claude-swap account instances and the pick of the one with the most 7-day room, as the bridge's `anyAccount`. A Start naming "Any Claude subscription" launches on the pick; absent: the press answers 400. */
  anyAccount?: { instances(): string[] | Promise<string[]>; pick(): Promise<string | undefined> }
  /** The brief's override layers and policy line, as `StarterDeps.templates` and `repoPolicy`. Absent: the built-in briefs with no Policy line. */
  templates?: TemplateSource
  repoPolicy?: StarterDeps['repoPolicy']
  /** The model the hub last sent each thread, which a follow-up pick is judged against. Absent: held in memory only. */
  sentModels?: SentModels
}

/** The hub-owned record of the model sent to each thread (the bridge's `thread_model`), as T3's `{ id, value }` option list. */
export interface SentModels {
  get(threadId: string): SelectedModel | undefined
  set(threadId: string, model: SelectedModel): void
}

export interface RowLaunchDeps {
  options: LaunchOptions
  sentModels: SentModels
  /** The row after the action: the rows service's `get`, which takes the percent-encoded key. */
  get(id: string): Promise<PageRow>
  /** The row as a derive reads it now (`rows.fresh`), for admission. */
  fresh(id: string): Promise<PageRow>
  /** The allowlist's spelling of `repo` (any case), or undefined when the hub does not serve it. */
  repoNamed(repo: string): string | undefined
  /** The core row before the queue decoration, for Start now's admission of the queued press's op. */
  freshCore(id: string): Promise<import('../../../src/core/model.ts').Row>
  /** The held rows' running-thread count and one row by key, for the cap (docketship#2776). No method lists every row. */
  running: RunningView
  sources(): Promise<{ github: GithubSnapshot; policy: PolicySnapshot }>
  ledger(): LedgerSnapshot
  link: {
    launchOn(machineId: string, payload: LaunchPayload, onProgress?: (step: 'worktree' | 'thread') => void, requestId?: string, onLate?: (result: ReplyResult) => void | Promise<void>): Promise<ReplyResult>
    /** docketship#5006: the machines whose agent is connected now. Absent: a launch holds for no offline machine. */
    connected?(): readonly string[]
    machineOfEnvironment(environmentId: string): string | undefined
    /** docketship#5321: each machine's T3 environment id from its agent's hello, for the link to a thread it started. Absent: an answer carries no thread link. */
    t3EnvironmentIds?(): Record<string, string>
    /** docketship#3686: the `cli.js` path `machineId`'s agent reported in hello, or undefined. Absent: the hub's own path stands. */
    cliPathOf?(machineId: string): string | undefined
    /** The id of a live thread (not settled, archived, deleted or a subagent) on `machineId` whose branch is `branch`, or undefined. With `running`, only one whose current run is still going. */
    liveThreadOnBranch?(machineId: string, branch: string, only?: { running: boolean }): Promise<string | undefined>
    /** True once the hub holds the thread (an agent listed it). */
    listed?(threadId: string): Promise<boolean>
    command(threadId: string, verb: ThreadVerb, text?: string, modelSelection?: WireModel): Promise<unknown>
  }
  /** The hub's shared-store writes. Without them every launch verb answers 501. */
  writes?: RowWrites | undefined
  /** Reads the shared store again after a write, so the row a verb answers with holds it. */
  settle?: (() => Promise<void>) | undefined
  /** docketship#4073: the lessons a Start brief lists one line each (reqts/lessons.md § Brief index). Absent: no brief carries a lesson. */
  lessons?: Pick<LessonStore, 'matching' | 'carried'> | undefined
  /** `gh` for the Fix brief's reads. Absent: Fix answers 503. */
  gh?: Pick<GitHubPort, 'run'> | undefined
  roleGate?: RowRoleGate | undefined
  /** The settled threads a brief's context bundle lists, so an Answer or Review brief carries the bundle and its Policy line. Absent: the brief has no bundle. */
  history?: ((option: ActionTarget) => Promise<History>) | undefined
  newId: () => string
  now: () => Date
  log?: ((message: string) => void) | undefined
}

const recordId = (params: Params): string => {
  const id: unknown = 'recordId' in params ? params.recordId : undefined
  if (typeof id !== 'string' || id === '') throw new BadRequest('This method needs a row id: POST /api/rows/{id}:<verb>')
  return id
}

/** A wire model selection (options as a record) as the bridge's `SelectedModel` (a list of `{ id, value }`). */
export const selectedOf = (wire: WireModel): SelectedModel => ({
  instanceId: wire.instanceId,
  model: wire.model,
  ...(wire.options === undefined ? {} : { options: Object.entries(wire.options).flatMap(([id, value]) => (typeof value === 'string' || typeof value === 'boolean' ? [{ id, value }] : [])) }),
})
/** The link's form of a `SelectedModel`. */
export const wireOf = (model: SelectedModel): WireModel => ({ instanceId: model.instanceId, model: model.model, ...(model.options === undefined ? {} : { options: Object.fromEntries(model.options.map((o) => [o.id, o.value])) }) })

/** The brief of each launch kind: the bridge's builders, over the hub's template and policy sources. */
const briefFor = (deps: Pick<StarterDeps, 'templates' | 'repoPolicy' | 'gh'>, op: SpecOp, text: string | undefined, history: History | undefined): ((option: ActionTarget, overrides: StartOverrides) => Promise<string>) => {
  switch (op) {
    case 'start':
    case 'start-new':
      // docketship#4856: the hub's relaunch of a cut-off run on a story with an open PR adds its paragraph after the brief.
      return async (option, overrides) => {
        const brief = await (withBundle(deps, 'start', firstMessage, 'start')(option, history, overrides) as Promise<string>)
        return text === undefined ? brief : `${brief}\n\n${text}`
      }
    case 'answer':
      return (option, overrides) => withBundle(deps, 'answer', answerMessage, 'answer')(option, history, overrides) as Promise<string>
    case 'answer-with-text':
      return (option, overrides) =>
        withBundle(deps, 'answer', (o, layers, reconfirm, opts) => `${answerMessage(o, layers, reconfirm, opts)}\n\n${text ?? ''}\n\n${ANSWER_FOOTER}`, 'answer')(option, history, overrides) as Promise<string>
    case 'review':
      return (option, overrides) => withBundle(deps, 'review', reviewMessage, 'review')(option, history, overrides) as Promise<string>
    case 'define':
      return (option, overrides) => withBundle(deps, 'define', defineMessage, 'define')(option, history, overrides) as Promise<string>
    case 'repro':
      return (option, overrides) => withBundle(deps, 'repro', reproMessage, 'repro')(option, history, overrides) as Promise<string>
    case 'verify':
      return (option, overrides) => withBundle(deps, 'verify', verifyMessage, 'verify')(option, history, overrides) as Promise<string>
    case 'unblock':
      return (option, overrides) => withBundle(deps, 'unblock', unblockMessage, 'unblock')(option, history, overrides) as Promise<string>
    case 'approve':
      return async (option, overrides) => approveMessage(option, overrides.profile === undefined ? {} : { profile: overrides.profile })
    case 'thread-on-this':
      return async (option, overrides) => {
        const brief = threadMessage(option, history ?? [], (await deps.templates?.('thread', repoOf(option))) ?? [], policyFor(deps, option), overrides.profile)
        return text === undefined ? brief : `${brief}\n\n${ownerName()}'s instruction for this thread: ${text}`
      }
    case 'discuss':
      // docketship#5024: Discuss on a stuck row carries the row's epic, issue, PR and cause after the brief.
      return async (option) => {
        const brief = discussMessage(option, history ?? [], { policy: policyFor(deps, option) })
        return text === undefined ? brief : `${brief}\n\nWhy this row is stuck:\n${text}`
      }
    case 'fix':
      return (option, overrides) => fixBrief(deps)(option, history, overrides) as Promise<string>
    case 'retry':
      throw new Error('retry resolves to the op of the failed launch before a brief is built')
  }
}

/** The op a failed launch of this kind repeats (the bridge's launcher `retry` runs the attempt registered for the record's kind). */
const RETRY_OP: Partial<Record<LaunchRecord['kind'], SpecOp>> = { start: 'start-new', answer: 'answer', review: 'review', define: 'define', repro: 'repro', approve: 'approve', verify: 'verify', unblock: 'unblock', fix: 'fix', thread: 'thread-on-this', discuss: 'discuss' }

const overridesOf = (body: ActionBody): StartOverrides => ({
  ...('modelSelection' in body && body.modelSelection !== undefined ? { modelSelection: body.modelSelection } : {}),
  ...('modelMode' in body && body.modelMode === 'auto' ? { modelMode: 'auto' as const } : {}),
  ...('environmentId' in body && body.environmentId !== undefined ? { environmentId: body.environmentId } : {}),
  ...('runtimeMode' in body && body.runtimeMode !== undefined ? { runtimeMode: body.runtimeMode } : {}),
  ...('autostart' in body && body.autostart === true ? { autostart: true as const } : {}),
})
/** What a launch press asks for, as one string: two presses with the same shape launch the same thread. `requestId` and `subject` are not part of it. */
const shapeOf = (body: ActionBody): string => JSON.stringify([body.op, overridesOf(body), 'text' in body ? body.text : undefined])

/** The start of the message an agent sends when no T3 runs on its machine (`liveT3Origin`, packages/agent/src/t3-live.ts). */
const NO_LOCAL_T3 = 'no T3 is running on this machine'

/** The code a failed launch records, from the error the agent's reply became (the bridge's `LaunchFailure` codes). */
export const failureCodeOf = (error: unknown): LaunchRecord['errorCode'] => {
  const message = errorMessage(error)
  if (configBlockOf(message) !== null) return 'config-blocked'
  // docketship#2292: T3 answered the agent's launch with a refusal.
  if (typeof error === 'object' && error !== null && 'data' in error && (error as { data?: { outcome?: unknown } }).data?.outcome === 'rejected') return 't3-rejected'
  if (error instanceof Unavailable || error instanceof Timeout) return 't3-unreachable'
  // docketship#2744: an agent built before its missing-T3 error became a `T3Error` answers this message as a plain `internal` failure.
  if (message.startsWith(NO_LOCAL_T3)) return 't3-unreachable'
  if (error instanceof BadRequest) return /project|checkout/i.test(message) ? 'no-project' : 'worktree'
  return 'internal'
}

/** What a launch that went out answers: the thread it started. */
export interface LaunchAnswer {
  threadId: string
  /** A live thread already held the worktree, so nothing was launched. */
  existing?: true
  /** The thread was brought forward in T3. */
  opened?: true
  /** A Start: where it ran and why. */
  runner?: 'local'
  reason?: string
  /** A Start: the model it launched on and where that came from. */
  model?: { instanceId: string; model: string; source: 'override' | 'policy' | 'config' | 'auto'; policyMiss?: string; tier?: string; lane?: string }
}
type LaunchResult = LaunchAnswer
/** What a launch needs of the thing it starts a thread for: a row, or (an error toast's Fix) a key and repo with no row. */
type LaunchSubject = Pick<PageRow, 'key' | 'repo'> & { state?: PageRow['state'] }

/** docketship#4855: a promote launch's first message, from the plan its caller passes. */
const promoteBrief = (extra: LaunchExtra): string => {
  if (extra.promote === undefined) throw new Error('A promote launch names its lesson')
  return promoteLessonMessage(extra.promote)
}

/** docketship#2984: the branch prefix of an Ask-why thread's worktree. */
const ASK_WHY_PREFIX = 'ask-why'
/** What a launch verb answers: the row as it stands, and the launch it ran (absent when the press queued or sent a message). */
export type LaunchedRow = PageRow & { launch?: LaunchAnswer }

export const createRowLaunchVerbs = (deps: RowLaunchDeps) => {
  const { options } = deps
  const starter: Pick<StarterDeps, 'templates' | 'repoPolicy' | 'gh'> = {
    ...(options.templates === undefined ? {} : { templates: options.templates }),
    ...(options.repoPolicy === undefined ? {} : { repoPolicy: options.repoPolicy }),
    ...(deps.gh === undefined ? {} : { gh: deps.gh }),
  }

  /** A function that runs `fn` the first time it is called and does nothing after. */
  const once = (fn: () => void): (() => void) => {
    let ran = false
    return () => {
      if (ran) return
      ran = true
      fn()
    }
  }
  /** Counts `threads` launching on `key`'s entry, kept in place so the presses that hold the entry see it. */
  const markInFlight = (key: string, threads: number): void => {
    const entry = launching.get(key) ?? { claims: 0, doneAt: null }
    entry.inFlight = threads
    launching.set(key, entry)
  }
  /** Ends the in-flight count a launch set on `key`'s entry; an entry holding no press, no answer and no launch goes. */
  const clearInFlight = (key: string): void => {
    const entry = launching.get(key)
    if (entry === undefined) return
    entry.inFlight = 0
    if (entry.claims === 0 && entry.doneAt === null) launching.delete(key)
  }
  // ONBOARD-252: a FIFO lock for launches under a cap, so each count sees the previous launch's claim.
  let slotTail: Promise<void> = Promise.resolve()
  const acquireSlot = (): Promise<() => void> => {
    let release = (): void => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const ready = slotTail.then(() => release)
    slotTail = slotTail.then(() => held)
    return ready
  }
  /**
   * Launches by row key. `claims` counts presses behind the slot or launching; `doneAt` is set once a launch answered, and the entry then counts as a running thread until the rows show the
   * row busy, or `LAUNCH_VISIBLE_MS` passes (a thread T3 never lists must not hold a slot for good).
   */
  const launching = new Map<string, LaunchingEntry>()
  /** The first answer of each (row, requestId): a repeat press answers it again and launches nothing. */
  const pressed = new Map<string, Promise<PageRow>>()

  const refuse = async (op: ActionOp): Promise<void> => {
    const gate = deps.roleGate
    const denied = gate === undefined ? null : gate.refusal !== undefined ? await gate.refusal(op) : gate.cachedRefusal(op)
    if (denied != null) throw new Forbidden(denied)
  }
  const writes = (): RowWrites => {
    if (deps.writes === undefined) throw new GeneralError('This hub has no shared store to launch through', { code: 501 })
    return deps.writes
  }
  const answered = async (key: string, params: Params, launch?: LaunchAnswer): Promise<LaunchedRow> => {
    await deps.settle?.()
    const row = await deps.get(encodeURIComponent(key))
    const own = params.provider === undefined ? structuredClone(row) : { ...row }
    return launch === undefined ? own : { ...own, launch }
  }

  /** Launches this hub sent that their machine's agent has not listed yet, by machine; each counts as a running thread there, so a burst of Starts spreads before any load or thread report moves. */
  const unlisted = new Map<string, Array<{ threadId: string; at: number }>>()
  const unlistedOn = async (machine: string): Promise<number> => {
    const held = unlisted.get(machine) ?? []
    const at = deps.now().getTime()
    const still: typeof held = []
    for (const entry of held) {
      if (at - entry.at > LAUNCH_VISIBLE_MS) continue
      if (deps.link.listed !== undefined && (await deps.link.listed(entry.threadId).catch(() => false))) continue
      still.push(entry)
    }
    unlisted.set(machine, still)
    return still.length
  }

  /** The T3 machine a press runs on: no id, `local` and `auto` run on the default machine (`launchMachine` lets `auto` and no id pick another first); any other id is a T3 environment id some connected agent reported. */
  const machineFor = (environmentId: string | undefined): string => {
    if (environmentId === undefined || environmentId === 'local' || environmentId === 'auto') return options.defaultMachine
    const machine = deps.link.machineOfEnvironment(environmentId)
    if (machine === undefined) throw new NotFound(`No agent has reported T3 environment ${environmentId}`)
    return machine
  }

  /** #145: the chosen model must be in the provider catalog unless it is the project's config default. */
  const modelProblem = (repo: string, overrides: StartOverrides): string | null => {
    const chosen = overrides.modelSelection
    if (chosen === undefined) return null
    const configDefault = settingsFor(options.config, repo).modelSelection
    if (chosen.instanceId === configDefault.instanceId && chosen.model === configDefault.model && chosen.options === undefined) return null
    return validateModelSelection(options.config.providers, chosen)
  }

  /** The press with "Any Claude subscription" replaced by the account instance that has the most room; a press naming no such entry comes back unchanged. */
  const anyAccountResolved = async (requested: StartOverrides): Promise<StartOverrides> => {
    if (requested.modelSelection?.instanceId !== ANY_ACCOUNT) return requested
    const instanceId = await options.anyAccount?.pick()
    if (instanceId === undefined) throw new BadRequest('Any Claude subscription found no claude-swap account that maps to a T3 instance; pick a provider by name.')
    return { ...requested, modelSelection: { ...requested.modelSelection, instanceId } }
  }

  /** Admission, as `admission` in src/app/launch.ts: the op's own check on a row derived afresh; a press that retries a failed Start runs as Retry; Start now runs the queued press's op. */
  const admitted = async (key: string, body: ActionBody, queued: ActionBody | undefined, bypassAdmit = false) => {
    await refuse(body.op)
    const row = await deps.fresh(encodeURIComponent(key))
    const retries = body.op === 'start' && row.state.kind === 'busy' && row.state.work.kind === 'failed' && row.presentation.actions.some((a) => a.op === 'retry')
    const effective: ActionBody = retries ? { ...body, op: 'retry' } : body
    const sources = await deps.sources()
    // docketship#2292: the row's ladder id (`WID-5`, from the epic prefixes the rows read) names the branch and worktree, as the bridge's `ladderIdOf` does.
    const option = actionTargetOfRow(row, { project: '', github: sources.github, policy: sources.policy, ladderIdOf: () => row.ladderId, launches: [...deps.ledger().launches, ...(deps.ledger().foreign ?? [])], automation: deps.ledger().automation })
    if (ISSUE_BOUND_OPS.has(effective.op) && option.kind !== 'pr' && option.kind !== 'env' && parseIssueUrl(option.url, 'github-exact') === null) {
      throw new Conflict(`${effective.op} needs the row's issue url, and ${row.key} has no issue url (url: ${option.url ?? 'none'})`)
    }
    // docketship#821: autostart presses Start on a Draft row whose Done-when is missing; the row lists Define, and the Start brief writes the Done-when (src/app/launch.ts, the bridge's admission).
    const admitOp = effective.op === 'start' && 'autostart' in effective && effective.autostart === true && isMissingDoneWhen(row.state.facts) ? 'define' : effective.op === 'start-now' ? (queued?.op ?? 'start') : effective.op
    // docketship#2288: a Fix on a PR row busy with an unsettled `missing` story thread lists no Fix action; the Fix pick already checked what that action would, as the bridge's tick does.
    // The page row of a PR red on `moscow-review` lists Review (`waitingOnProcess`), and the core row the drain admits on does not, so a Review that queued at the cap is admitted on the same facts.
    const queuedMoscowReview = effective.op === 'start-now' && queued?.op === 'review' && option.moscowReview === true
    const result = bypassAdmit || queuedMoscowReview ? { ok: true as const } : admit(effective.op === 'start-now' ? await deps.freshCore(encodeURIComponent(key)) : row, { subject: row.key, op: admitOp })
    if (!result.ok) throw new Conflict(result.reason)
    return { row, option, body: effective, sources }
  }

  /** The connected machines that track the subject's repo, each counting the launches it has not listed yet as running threads. */
  const autoCandidates = async (subject: { key: string; repo: string }): Promise<MachineCandidate[]> => {
    const candidates = await options.autoMachines!(subject.repo).catch((error: unknown) => {
      deps.log?.(`launch machine: ${subject.key}: machines not read, the default machine stands: ${errorMessage(error)}`)
      return [] as MachineCandidate[]
    })
    return Promise.all(candidates.map(async (c) => ({ ...c, threads: c.threads + (await unlistedOn(c.machine)) })))
  }

  /**
   * docketship#2874: true when an auto launch has no machine with room and the default machine, the one the launch would fall back to, reported a load above its own limit. The thread cap
   * lifts the default machine's load hold while another machine has room, but counts that machine's threads without the launches it has not listed yet; a burst of picks can fill it, and
   * the fallback would then send the next one to the loaded default machine. The press queues instead. A default machine that reported no load keeps the fallback (nothing is known of it).
   * docketship#3865: also true when every machine reported a reading and none admits (`noRoomReason`: CPU busy, memory or load). The thread cap read the readings earlier; a reading
   * that arrives between that check and the launch would otherwise send the launch to the default machine with every machine over its gate.
   */
  const autoLaunchHeld = async (subject: { key: string; repo: string }, environmentId: string | undefined): Promise<boolean> => {
    if ((environmentId !== undefined && environmentId !== 'auto') || options.autoMachines === undefined) return false
    const counted = await autoCandidates(subject)
    if (pickLaunchMachine(counted, options.defaultMachine) !== undefined) return false
    // docketship#5006: no machine takes it and the default machine's agent is not connected, so the launch would fail with nothing to send to; it waits for a machine to return.
    // A repeat of a `not-listed` launch is pinned to its first machine (`unlistedLaunchOf`), so it is not held here; it fails, with no failure recorded, until that machine returns.
    const state = 'state' in subject ? (subject as LaunchSubject).state : undefined
    const pinned = state?.kind === 'busy' && state.work.kind === 'failed' && state.work.why === 'not-listed'
    const online = pinned ? undefined : deps.link.connected?.()
    if (online !== undefined && !online.some((m) => m.toLowerCase() === options.defaultMachine.toLowerCase())) return true
    if (noRoomReason(counted) !== undefined) return true
    const own = counted.find((c) => c.machine.toLowerCase() === options.defaultMachine.toLowerCase())
    return own !== undefined && own.load !== null && own.maxLoad !== null && own.load > own.maxLoad
  }

  /** `auto` or no environment: the connected machine with the most headroom (one log line per pick), else the default machine; any other environment id is `machineFor`'s. */
  const launchMachine = async (row: LaunchSubject, environmentId: string | undefined): Promise<string> => {
    if ((environmentId !== undefined && environmentId !== 'auto') || options.autoMachines === undefined) return machineFor(environmentId)
    const counted = await autoCandidates(row)
    const pick = pickLaunchMachine(counted, options.defaultMachine)
    if (pick === undefined) {
      deps.log?.(`launch machine: ${row.key}: ${noRoomReason(counted) ?? `no machine admits a thread (${machineReadings(counted)})`}; the default machine stands`)
      return options.defaultMachine
    }
    deps.log?.(`launch machine: ${row.key} -> ${pick.machine} (${pickDetail(pick)})`)
    return pick.machine
  }

  /** Writes the launch record to the shared `launch` set under the hub's owner id; a record the schema does not accept is logged, since the launch already ran. */
  const putLaunch = async (record: Record<string, unknown>): Promise<void> => {
    const parsed = SharedLaunchSchema.omit({ owner: true }).safeParse({ dismissedAt: null, ...record })
    if (!parsed.success) return void deps.log?.(`launch record for ${String(record.subjectKey)} not written: ${parsed.error.message.slice(0, 200)}`)
    await writes().putLaunch(parsed.data)
  }

  /**
   * docketship#4405: the launch a `not-listed` row reads as failed, when the launch about to run repeats its kind. `not-listed` says only that T3 listed no thread in time, so that launch's thread can
   * still land. The repeat keeps its thread id, command id and machine (reqts/row-lifecycle.md §5): the agent joins it to a launch it still runs, T3 replays a command it accepted, and T3 refuses a second thread of that id.
   */
  const unlistedLaunchOf = (row: LaunchSubject, kind: string): LaunchRecord | undefined => {
    const work = row.state?.kind === 'busy' ? row.state.work : undefined
    if (work?.kind !== 'failed' || work.why !== 'not-listed' || work.launch.kind !== kind) return undefined
    return deps.ledger().launches.find((l) => l.subjectKey === row.key && l.threadId === work.launch.threadId && l.errorCode === null && l.dismissedAt === null)
  }

  const settingsOf = (repo: string): ThreadSettings => settingsFor(options.config, repo)

  /** docketship#4073: a Start's row with the lessons its brief lists: one query, on the row's repo and its title and Done-when. A read that fails logs why, and the brief carries none. */
  const withLessons = (repo: string, option: ActionTarget, op: LaunchKindOp): ActionTarget => {
    if ((op !== 'start' && op !== 'start-new') || deps.lessons === undefined) return option
    try {
      const found = deps.lessons.matching(repo, lessonQuery(option.title, option.doneWhen ?? []), BRIEF_LESSON_LIMIT)
      return found.length === 0 ? option : { ...option, lessons: found.map(({ id, title }) => ({ id, title })) }
    } catch (error) {
      deps.log?.(`launch ${option.id}: lessons not read, the brief carries none: ${errorMessage(error)}`)
      return option
    }
  }

  /** docketship#5006: an auto launch's machine dropped before the command went out and no other machine can take it. */
  class NoMachineOnline extends Unavailable {}

  /** The launch itself: brief, model, machine, `launch` over the link with the disabled-provider retry, then the shared launch record. */
  const launchNow = async (row: LaunchSubject, option: ActionTarget, body: ActionBody, op: LaunchKindOp, extra: LaunchExtra = {}): Promise<LaunchResult> => {
    const requestedAsPressed = overridesOf(body)
    // docketship#2474: "Any Claude subscription" runs on the account instance with the most 7-day room, as the bridge's `launchWith` resolves it.
    const requested = await anyAccountResolved(requestedAsPressed)
    const problem = modelProblem(row.repo, requested)
    if (problem !== null) throw new BadRequest(problem)
    // docketship#2468: a Start new on a PR or env row runs as Fix (`run`), and is still a Start new: it never answers with a live thread, and a quota-ended row leaves the model to the selector.
    // docketship#4101: an attempt is always a new thread on its own branch.
    const startNew = op === 'start-new' || body.op === 'start-new' || extra.attempt !== undefined
    // A Run press on a row that ran out of quota leaves the model to the selector: the saved choice may be the account that is out.
    const quotaEnded = startNew && row.state?.kind === 'busy' && row.state.work.kind === 'ended' && row.state.work.ending.kind === 'errored' && row.state.work.ending.reason === 'quota'
    const overrides: StartOverrides = quotaEnded ? { ...Object.fromEntries(Object.entries(requested).filter(([k]) => k !== 'modelSelection')), modelMode: 'auto', quotaRerun: true } : requested
    const kind = op === 'start-new' ? 'start' : op === 'thread-on-this' ? 'thread' : op === 'answer-with-text' ? 'answer' : op
    const repeated = unlistedLaunchOf(row, kind)
    const machine = repeated?.machine ?? (await launchMachine(row, overrides.environmentId))
    const spec = specOf(op)
    const names = worktreeNames(option, spec.branchPrefix ?? 'story')
    // docketship#4101: the agent names a worktree directory from the story's id and title, so each attempt names its own, or all of a group would share one checkout.
    const own = extra.attempt === undefined ? undefined : attemptNames(names, extra.attempt.index, extra.attempt.generation)
    const promoting = extra.promote === undefined ? undefined : { branch: extra.promote.branch, dirName: extra.promote.branch.replace('/', '-') }
    const target = own ?? promoting ?? (op === 'fix' ? fixTarget(option) : op === 'cleanup' ? CLEANUP_TARGET : undefined)
    const branch = target?.branch ?? names.branch
    // SPEND-8: only a Start names the runner it ran on and why.
    const routed = op === 'start' || op === 'start-new'
    const route = routed ? (options.route === undefined ? { runner: 'local' as const, reason: 'no router configured' } : await options.route(row.repo)) : undefined
    const stamp = (result: LaunchResult): LaunchResult => (route === undefined ? result : { ...result, runner: route.runner, reason: route.reason })
    // PICKER-41: a live thread already on the branch answers the press instead of a second launch (Start new always launches a new thread).
    if (!startNew) {
      const live = await deps.link.liveThreadOnBranch?.(machine, branch, extra.pastEndedThread === true ? { running: true } : undefined)
      if (live !== undefined) return stamp({ threadId: live, existing: true })
    }
    const settings = settingsOf(row.repo)
    const configured: SelectedModel = settings.modelSelection
    // docketship#2292: the bridge's model rule (src/launch/model-pick.ts): request > repo policy > config, with the selector for an Auto press or an autostart.
    const modelPolicy = options.modelPolicy
    const policyRead = overrides.modelSelection === undefined && modelPolicy !== undefined ? modelPolicy(row.repo).catch((error: unknown): ModelPolicyResult => ({ reason: `policy unreadable: ${errorMessage(error)}` })) : undefined
    const prefixOf = spec.branchPrefix ?? 'story'
    const picked = await pickLaunchModel({
      base: configured,
      overrides,
      policyRead,
      // docketship#4855: the selector reads an issue, and a lesson has none, so a promote thread runs on the configured model.
      modelSelect: op === 'promote' ? undefined : options.modelSelect,
      providers: () => options.config.providers,
      option: { id: option.id, title: option.title, url: option.url },
      branchPrefix: op === 'start' || op === 'start-new' ? 'start' : prefixOf,
      reportsMiss: routed,
      warn: (line) => deps.log?.(line),
      info: (line) => deps.log?.(line),
      onSelectorError: (error) => deps.log?.(`launch ${row.key}: the model selector failed, the configured model stands: ${errorMessage(error)}`),
    })
    // docketship#3804: the instance an automation rule picked (a quota relaunch's unblocked account) replaces the selector's instance, keeping its model and options. An instance the catalog does not hold with that model is logged and ignored.
    const escalated = extra.escalation !== undefined && op === 'fix' ? await options.escalationModel?.() : undefined
    if (escalated !== undefined) deps.log?.(`launch ${row.key}: escalated Fix on model=${escalated.model} instance=${escalated.instanceId}`)
    const chosen: SelectedModel = ((): SelectedModel => {
      if (escalated !== undefined) return escalated
      if (extra.instanceId === undefined || extra.instanceId === picked.modelSelection.instanceId) return picked.modelSelection
      const candidate: SelectedModel = { ...picked.modelSelection, instanceId: extra.instanceId }
      const refused = validateModelSelection(options.config.providers, candidate)
      if (refused === null) return candidate
      deps.log?.(`launch ${row.key}: the picked instance ${JSON.stringify(extra.instanceId)} is ignored: ${refused}`)
      return picked.modelSelection
    })()
    const text = 'text' in body ? body.text : undefined
    const history = deps.history === undefined || op === 'promote' ? undefined : await deps.history(option)
    const lessoned = withLessons(row.repo, option, op)
    // docketship#4101: an attempt's brief carries which attempt it is and its branch.
    const briefed = extra.attempt === undefined ? lessoned : { ...lessoned, attempt: { index: extra.attempt.index, count: extra.attempt.count, branch } }
    // docketship#1076: the brief renders for the provider the launch resolved; a fallback onto another provider renders it again.
    // docketship#3680: the hub renders the brief with its own Node path, which a machine other than the default one does not have (exit 127), so a brief for another machine names `node`; docketship#3686: and the `cli.js` that machine's agent reported in hello, when it reported one (as `renderBrief` in src/launch/start.ts does for a remote start, #2937).
    const onOtherMachine = machine !== options.defaultMachine
    const briefOf = async (selection: SelectedModel): Promise<string> => {
      const profile = profileFor(selection)
      const rendered = op === 'promote' ? promoteBrief(extra) : op === 'cleanup' ? cleanupMessage(row.repo, extra.cleanup ?? []) : await briefFor(starter, op, text, history)(briefed, profile === FULL_PROFILE ? overrides : { ...overrides, profile })
      const withEscalation = op === 'fix' && extra.escalation !== undefined ? `${rendered}\n\n${extra.escalation}` : rendered
      const cliPath = onOtherMachine ? deps.link.cliPathOf?.(machine) : undefined
      return onOtherMachine ? retargetNode(withEscalation, cliPath === undefined ? {} : { cliPath }) : withEscalation
    }
    const brief = await briefOf(chosen)
    const prefix = prefixOf
    const threadId = repeated?.threadId ?? threadIdFor(row.key, deps.newId())
    let commandId = repeated?.commandId ?? deps.newId()
    const at = deps.now().toISOString()
    // A repeat updates its record in place: the launch keeps when it began, and counts one more attempt.
    const attempt = { createdAt: repeated?.createdAt ?? at, attempts: (repeated?.attempts ?? 0) + 1, attemptedAt: at }
    // docketship#2259: an autostart launch is marked in its shared record, so every machine counts the hour's autostarts from the shared set.
    // docketship#4108: a start or fix launch for a repo with `sandbox: container` records the choice in the launch record's args, so a Retry repeats it. A Retry sends the stored choice; any other press reads the repo's policy once, here.
    const sandbox = sandboxApplies(kind) ? (extra.sandbox ?? sandboxOf(options.repoPolicy?.(row.repo, option.labels)?.sandbox)) : 'none'
    // docketship#4101: an attempt's record carries `args.attempt` with the model the launch ended on, so the args are read again for each model tried.
    const argsFor = (selection: SelectedModel): { args?: Record<string, unknown> } => {
      const launchArgs = { ...(extra.attempt !== undefined ? { attempt: { ...extra.attempt, model: selection.model, instanceId: selection.instanceId, branch } } : op === 'cleanup' ? { overrides: { cleanup: extra.cleanup ?? [] } } : {}), ...(sandbox === 'container' ? { sandbox } : {}) }
      return Object.keys(launchArgs).length === 0 ? {} : { args: launchArgs }
    }
    let automatic = { ...(overrides.autostart === true ? { autostart: true as const } : {}), ...argsFor(chosen) }
    // docketship#2292: the launch record exists before the agent is told, so the row reads Starting with the step the agent is on; the agent's reply, or a failure, replaces it.
    // docketship#4074: the lesson ids the brief carries ride in the launch record, so the record says what the brief served.
    const carried = briefed.lessons?.map((lesson) => lesson.id) ?? []
    const served = carried.length === 0 ? {} : { lessons: carried }
    const inFlight = (step: 'worktree' | 'thread'): Promise<void> => putLaunch({ threadId, subjectKey: row.key, kind, ...attempt, commandId, machine, step, errorCode: null, errorText: null, ...served, ...automatic })
    // docketship#2288: the lease may have moved since the runner checked; an autostart launch goes out only while the store still names this hub.
    if (overrides.autostart === true && options.mayAutostart !== undefined && !(await options.mayAutostart())) throw new Conflict(`${row.key} was not launched: this hub no longer holds the launch lease`)
    await inFlight('worktree')
    // The press is durable now: a caller that answers early (`onRecorded`) may do so, and the rest of the launch finishes behind it.
    extra.onRecorded?.()
    // docketship#3802: the hub picked the instance from its own T3; another machine names the same account's instance differently. A miss is logged once and the picked id goes as before.
    const accounts = machine === options.defaultMachine || options.accountSources === undefined ? [] : await options.accountSources().catch((error: unknown) => {
      deps.log?.(`launch ${row.key}: account sources not read, instances are sent as picked: ${errorMessage(error)}`)
      return [] as readonly AccountSourceRow[]
    })
    const onMachine = (selection: SelectedModel): SelectedModel => {
      if (machine === options.defaultMachine) return selection
      const found = instanceOnMachine({ instanceId: selection.instanceId, machine, from: options.defaultMachine, accounts, instanceMap: options.instanceMaps?.(machine) })
      return found.kind === 'mapped' ? { ...selection, instanceId: found.instanceId } : selection
    }
    if (machine !== options.defaultMachine && instanceOnMachine({ instanceId: chosen.instanceId, machine, from: options.defaultMachine, accounts, instanceMap: options.instanceMaps?.(machine) }).kind === 'miss') {
      deps.log?.(`launch ${row.key}: provider instance ${JSON.stringify(chosen.instanceId)} has no counterpart on machine ${JSON.stringify(machine)}; it is sent as picked`)
    }
    // docketship#5006: the agent answered after the hub's wait ended. Its reply names the thread it started, so the launch record is written as a reply in time would have written it, with its attempt time reset to now (the shared record keeps no send time, so the listing window runs from `attemptedAt`, and the first attempt's is long past). A row that moved on to another launch keeps that one.
    const lateLaunch = (selection: SelectedModel, sentCommandId: string) => async (late: ReplyResult): Promise<void> => {
      const current = deps.ledger().launches.find((l) => l.subjectKey === row.key)
      if (current === undefined || current.threadId !== threadId || current.errorCode !== null || current.dismissedAt !== null) {
        deps.log?.(`launch ${row.key}: late reply of ${sentCommandId} not recorded, the row moved to another launch`)
        return
      }
      const stamped = deps.now().toISOString()
      await putLaunch({ ...(late.launch ?? { threadId: late.threadId ?? threadId, subjectKey: row.key, kind, ...attempt, errorCode: null, errorText: null }), ...(repeated === undefined ? {} : attempt), attemptedAt: stamped, commandId: sentCommandId, machine, ...served, ...automatic, ...argsFor(selection) })
    }
    let sends = 0
    const send = async (selection: SelectedModel): Promise<ReplyResult> => {
      // docketship#4405: the agent and T3 answer a repeated command id with its first answer, so a second send of this press (another provider instance) takes a new one, recorded before it goes.
      if (sends++ > 0) {
        commandId = deps.newId()
        await inFlight('worktree')
      }
      return deps.link
        .launchOn(machine, {
          title: threadTitleFor(prefix, extra.attempt === undefined ? option.title : `${option.title} (attempt ${extra.attempt.index} of ${extra.attempt.count})`),
          brief: profileFor(selection) === profileFor(chosen) ? brief : await briefOf(selection),
          modelSelection: wireOf(onMachine(selection)),
          runtimeMode: overrides.runtimeMode ?? settings.runtimeMode,
          interactionMode: settings.interactionMode,
          worktree: {
            strategy: 'new',
            ...(settings.baseBranch === undefined ? {} : { baseBranch: settings.baseBranch }),
            branch,
            prepare: { repo: row.repo, id: option.id, title: option.title, branchPrefix: prefix, ...(option.ladderId === undefined ? {} : { ladderId: option.ladderId }), ...(target === undefined ? {} : { target }) },
          },
          threadId,
          launch: { subjectKey: row.key, kind },
          ...(sandbox === 'container' ? { sandbox } : {}),
        }, (step) => void inFlight(step).catch((error: unknown) => deps.log?.(`launch ${row.key}: step ${step} not recorded: ${errorMessage(error)}`)), commandId, lateLaunch(selection, commandId))
        .catch((error: unknown) => {
          // The agent's T3 refusal for a disabled instance reaches the hub as a failed command; the retry runs on the message, as `retryOnDisabledInstance` reads a T3 rejection.
          if (disabledProviderInstance(errorMessage(error)) !== null) throw new T3Error(errorMessage(error), { outcome: 'rejected', cause: error })
          throw error
        })
    }
    let reply: ReplyResult
    let used: SelectedModel = chosen
    try {
      const outcome = await retryOnDisabledInstance<ReplyResult, SelectedModel>(
        (selection) => send(selection ?? chosen),
        undefined,
        (rejected) => fallbackSelections({ providers: options.config.providers, selection: chosen, rejected, defaults: configured }),
      )
      reply = outcome.result
      used = outcome.used ?? chosen
      if (outcome.rejected !== null) deps.log?.(`launch ${row.key}: T3 reports provider instance ${JSON.stringify(outcome.rejected)} disabled; launched on ${JSON.stringify(used.instanceId)} instead`)
    } catch (error) {
      const cause = error instanceof T3Error && error.cause !== undefined ? error.cause : error
      // A worktree a live thread holds is a refusal (the bridge's 409), not a failed launch: the in-flight record is closed, and no failure is recorded.
      if (cause instanceof Conflict) {
        await writes().dismissLaunch(row.key, threadId, at)
        throw cause
      }
      // docketship#5006: the machine's agent was not connected when the command was to go out, so nothing was sent and nothing can land. An auto launch takes the machine the pick now names, once; with none, the
      // in-flight record is dismissed and the press waits in the start queue, with no failure recorded and no attempt spent.
      if (cause instanceof AgentNotConnected && repeated === undefined && extra.failedOver !== true && (overrides.environmentId === undefined || overrides.environmentId === 'auto') && options.autoMachines !== undefined) {
        await writes().dismissLaunch(row.key, threadId, at)
        const next = await launchMachine(row, overrides.environmentId)
        if (next !== machine && (deps.link.connected?.() ?? [next]).includes(next)) {
          deps.log?.(`launch ${row.key}: machine ${machine} is not connected; launching on ${next}`)
          return launchNow(row, option, body, op, { ...extra, failedOver: true })
        }
        throw new NoMachineOnline(`machine ${machine} is not connected and no other machine can take ${row.key}`)
      }
      // docketship#4178: a timeout is an unknown outcome, as the bridge's launcher reads it (src/launch/launcher.ts): the agent may still finish and T3 list this thread id. The in-flight
      // record stays, so the row reads Starting until T3 lists the thread or the unsent deadline turns it `not-listed`; a recorded failure would let Retry launch a second thread.
      if (cause instanceof Timeout) throw cause
      // docketship#4405: a repeat lost on the link says nothing about the first attempt, whose thread can still land. Its record goes back as it was, so the row reads `not-listed` and the next Retry keeps the ids.
      // docketship#4467: an agent that answers its own T3 call timed out (`outcome: 'unknown'`) says as little.
      if (repeated !== undefined && (lostOnTheLink(cause) || unknownOutcome(cause))) {
        await putLaunch({ ...repeated, commandId: repeated.commandId ?? commandId })
        throw cause
      }
      // docketship#4467: a first attempt whose agent link closed while it waited, or whose agent answered an unknown T3 outcome, is as unknown as a timeout: the agent may have finished and T3 may list the thread.
      // The in-flight record stays, so Retry past the unsent deadline keeps the thread id, command id and machine. A command that never left the hub (`AgentCommandUnavailable`) still records its failure.
      if (cause instanceof AgentDisconnected || unknownOutcome(cause)) throw cause
      // docketship#2315: the failure carries the hub's build id and the option the launch used (the hub's cause-cleared probe reads both: the build for an `internal` failure, the option to name a `worktree` failure's path).
      const failedOption = { id: option.id, title: option.title, ...(option.ladderId === undefined ? {} : { ladderId: option.ladderId }) }
      await putLaunch({ threadId, subjectKey: row.key, kind, ...attempt, commandId, machine, errorCode: failureCodeOf(cause), errorText: errorMessage(cause), ...automatic, args: { ...(automatic.args ?? {}), option: failedOption }, ...(options.buildId === undefined ? {} : { failedBuild: options.buildId }) })
      throw cause
    }
    // The disabled-provider retry may have launched on another model, which an attempt's record then names.
    automatic = { ...automatic, ...argsFor(used) }
    deps.sentModels.set(reply.launch?.threadId ?? threadId, used)
    // docketship#4405: a repeat can be answered with the first attempt's reply, whose times are that attempt's, so the repeat's own times stand over it.
    await putLaunch({ ...(reply.launch ?? { threadId: reply.threadId ?? threadId, subjectKey: row.key, kind, ...attempt, errorCode: null, errorText: null }), ...(repeated === undefined ? {} : attempt), commandId, machine, ...served, ...automatic })
    const launchedId = reply.launch?.threadId ?? reply.threadId ?? threadId
    // docketship#4074: one `carried` event per lesson, naming the thread and the story. The merge credit reads them by story, because a later launch overwrites the story's launch record. A failed write only warns: the thread is out.
    if (carried.length > 0) {
      try {
        deps.lessons?.carried(carried, { threadId: launchedId, story: row.key, now: deps.now().getTime() })
      } catch (error) {
        deps.log?.(`launch ${row.key}: the carried lessons were not recorded: ${errorMessage(error)}`)
      }
    }
    unlisted.set(machine, [...(unlisted.get(machine) ?? []), { threadId: launchedId, at: deps.now().getTime() }])
    options.onLaunched?.(machine)
    // docketship#2288: each accepted autostart Start is recorded under its thread with the machine it ran on, so the hourly count sees every launch and applies the machine rate per machine.
    // The thread is already out, so a failed count write only warns: the `launch` record above still counts it (ledger-sync's legacy fallback), and failing here would free the runner's claim and invite a second launch.
    if (overrides.autostart === true && (kind === 'start' || kind === 'promote')) {
      await writes().putAutostartLaunch({ threadId: launchedId, subjectKey: row.key, machine, attemptedAt: at }).catch((error: unknown) => deps.log?.(`autostart count: ${row.key} launched but its autostart-launch record was not written: ${error instanceof Error ? error.message : String(error)}`))
    }
    // SPEND-8, #96: one line per Start naming the runner and the reason, and one naming the model and where it came from.
    if (op === 'start' && route !== undefined) {
      deps.log?.(`start ${option.id}: runner=${route.runner} reason=${route.reason}`)
      deps.log?.(`start ${option.id}: model=${used.model} instance=${used.instanceId} source=${picked.source}${picked.policyMiss === undefined ? '' : ` policy=${picked.policyMiss}`}`)
    }
    // Only a Start reports its model back to the page.
    return stamp(routed ? { threadId: launchedId, model: { instanceId: used.instanceId, model: used.model, source: picked.source, ...(picked.policyMiss === undefined ? {} : { policyMiss: picked.policyMiss }), ...(picked.source === 'auto' && picked.autoSelection !== undefined ? { tier: picked.autoSelection.tier, lane: picked.autoSelection.lane } : {}) } } : { threadId: launchedId })
  }

  const capFor = async (repo: string, named: string | undefined): Promise<number> =>
    (await options.threadCap?.({ repo, ...(named === undefined || named === 'auto' ? {} : { machine: machineFor(named) }) })) ?? localThreadCap({ machineMaxThreads: options.config.maxThreads ?? DEFAULT_MAX_THREADS, totalMaxThreads: null } as Parameters<typeof localThreadCap>[0], 0)

  /**
   * The bridge's `withStartCap`: a press over the cap queues in the shared start queue; one under it launches behind a per-press claim. The slot serialises the count and the launch, and a launch
   * keeps counting as running after it answers until the rows show its thread (the bridge's `launchSeq` against `derivedSeq`, src/app/launch.ts:112-130), so the next count sees it. Admission runs
   * again under the slot on a row derived afresh, so two presses on one row cannot both launch.
   */
  const withStartCap = async (
    key: string,
    first: { row: PageRow; option: ActionTarget },
    readmit: () => Promise<{ row: PageRow; option: ActionTarget }>,
    body: ActionBody,
    op: LaunchKindOp,
    { bypassed }: { bypassed: boolean },
    extra: LaunchExtra = {},
  ): Promise<LaunchResult | undefined> => {
    const stories = await budgetGate(key, body)
    const counted = async (row: PageRow, option: ActionTarget): Promise<LaunchResult> => {
      const result = await launchNow(row, option, body, op, extra)
      if (result.existing !== true) await recordLaunches(stories, result)
      return result
    }
    const claimed = async (row: PageRow, option: ActionTarget): Promise<LaunchResult> => {
      if ('autostart' in body && body.autostart === true) return counted(row, option)
      const outcome = await writes().effects.run({ subject: key, kind: op === 'fix' ? 'fix' : 'launch', instance: `press:${body.requestId ?? deps.newId()}` }, () => counted(row, option))
      if (outcome.ran) return outcome.value
      if (outcome.reason === 'held') throw new Conflict(`this press already launched: ${outcome.detail}`)
      throw new Unavailable(`The shared state store is down, so this hub launches nothing: ${outcome.detail}`)
    }
    // A press that names a machine holds on that machine's limits; an auto or absent one on the limits the hub reads for the machine `launchMachine` would pick.
    const named = overridesOf(body).environmentId
    const cap = await capFor(first.row.repo, named)
    // A press takes a slot when it starts a new thread: a busy row whose thread is live gets a turn instead, but one whose work ended starts a new thread.
    const takesSlot = (row: PageRow): boolean => specOf(op).newThread || row.state.kind !== 'busy' || row.state.work.kind === 'ended'
    const running = (waiting: boolean): Promise<number> => runningNow({ view: deps.running, launching, key, waiting, now: deps.now().getTime() })
    const queue = async (): Promise<undefined> => {
      const waitingPress = await writes().queuedPress(key)
      if (waitingPress !== undefined && shapeOf(waitingPress) !== shapeOf(body)) {
        throw new Conflict(`${key} is already queued with a different Start (${waitingPress.op}); this press asked for ${body.op}. Cancel the queued press first.`)
      }
      if (waitingPress === undefined) await writes().queuePress(key, body.requestId === undefined ? { ...body, requestId: deps.newId() } : body)
      return undefined
    }
    const held = (): Promise<boolean> => autoLaunchHeld(first.row, named)
    if (!bypassed && takesSlot(first.row) && ((await running(true)) >= cap || (await held()))) return queue()
    const entry = launching.get(key) ?? { claims: 0, doneAt: null }
    entry.claims += 1
    launching.set(key, entry)
    const release = await acquireSlot()
    // docketship#5333: the slot covers the admission (the count and the claim). It is given back before the launch, which waits on an agent for up to the launch wait and counts as in flight meanwhile.
    const giveSlot = once(release)
    let launched = false
    let flying = false
    try {
      const { row, option } = await readmit()
      // A launch that answered and whose thread the rows do not show yet: the row would admit this press again.
      if (entry.doneAt !== null) throw new Conflict(`${key} was launched a moment ago and its thread is not listed yet`)
      if ((entry.inFlight ?? 0) > 0) throw new Conflict(`${key} is launching; wait for its answer`)
      if (!bypassed && takesSlot(row) && ((await running(false)) >= cap || (await held()))) return await queue()
      entry.inFlight = 1
      flying = true
      giveSlot()
      let result: LaunchResult
      try {
        result = await claimed(row, option)
      } catch (error) {
        if (error instanceof NoMachineOnline && !bypassed) {
          deps.log?.(`launch ${key}: ${error.message}; the press waits`)
          return await queue()
        }
        throw error
      }
      // A press that found a live thread started none, so no slot stays claimed for it.
      launched = result.existing !== true
      return result
    } finally {
      entry.claims -= 1
      if (flying) entry.inFlight = 0
      if (launched) entry.doneAt = deps.now().getTime()
      if (entry.claims === 0 && entry.doneAt === null && launching.get(key) === entry) launching.delete(key)
      giveSlot()
    }
  }

  /**
   * #1073: before a launch the hub starts on its own, a story whose budget is spent refuses it (409) and is parked once; a launch the owner pressed opens a new budget window for each story it
   * spends from. Returns those stories. A budget that cannot be read lets the launch go ahead, with a log line.
   */
  const budgetGate = async (key: string, body: ActionBody): Promise<string[]> => {
    const budget = options.storyBudget
    if (budget === undefined) return []
    const stories = budgetStoriesOf(key, (await deps.sources()).github.prs)
    const automatic = 'autostart' in body && body.autostart === true
    for (const story of stories) {
      let hit: Awaited<ReturnType<StoryBudget['check']>> = null
      try {
        if (!automatic) await budget.grant(story)
        else hit = await budget.check(story, 'launch')
      } catch (error) {
        deps.log?.(`story budget for ${story} not read, ${body.op} goes ahead: ${errorMessage(error)}`)
      }
      if (hit !== null) throw new Conflict(`${story.slice('story:'.length)}: ${describeHit(hit)}; the story is parked for ${ownerName()}`)
    }
    return stories
  }
  /** #1073: a launch that started a new thread counts once against each story it spends from. */
  const recordLaunches = async (stories: readonly string[], result: LaunchResult): Promise<void> => {
    const budget = options.storyBudget
    if (budget === undefined) return
    for (const story of stories) {
      try {
        await budget.recordLaunch(story, result.threadId)
      } catch (error) {
        deps.log?.(`story budget: launch ${result.threadId} not counted for ${story}: ${errorMessage(error)}`)
      }
    }
  }

  /** True once the hub holds the thread, polling every `intervalMs` for up to `timeoutMs`. Without a link that can tell, there is nothing to wait on. */
  const listed = async (threadId: string): Promise<boolean> => {
    if (deps.link.listed === undefined) return true
    const { timeoutMs, intervalMs } = options.focusWait ?? FOCUS_WAIT
    for (let waited = 0; ; waited += intervalMs) {
      if (await deps.link.listed(threadId).catch(() => false)) return true
      if (waited >= timeoutMs) return false
      await new Promise((resolve) => setTimeout(resolve, intervalMs))
    }
  }

  /**
   * PICKER-66, #473, #574: Thread on this and Answer bring the thread they launched, new or existing, forward in T3 on the machine that holds it, and the row's log records the focus. A focus that
   * fails only logs: the thread exists, and the answer names it without `opened`.
   */
  const focusThread = async (result: LaunchAnswer, key: string): Promise<LaunchAnswer> => {
    const started = performance.now()
    const record = async (attempt: { outcome: 'accepted' | 'failed'; httpStatus: number; error?: string }): Promise<void> => {
      try {
        await deps.writes?.recordAttempt(rowLogSubjectOf(key), { op: 'focus', requestId: deps.newId(), actor: 'james', durationMs: Math.round(performance.now() - started), args: { threadId: result.threadId }, resultThreadId: result.threadId, ...attempt })
      } catch (error) {
        deps.log?.(`row log: focus on ${key} not logged: ${errorMessage(error)}`)
      }
    }
    try {
      if (result.existing !== true && !(await listed(result.threadId))) throw new Error(`the hub did not list thread ${result.threadId} within ${(options.focusWait ?? FOCUS_WAIT).timeoutMs} ms`)
      await deps.link.command(result.threadId, 'open')
      await record({ outcome: 'accepted', httpStatus: 200 })
      return { ...result, opened: true }
    } catch (error) {
      // An existing thread no agent holds has nothing to open.
      if (result.existing === true && error instanceof NotFound) return result
      deps.log?.(`focus ${result.threadId} failed: ${errorMessage(error)}`)
      await record({ outcome: 'failed', httpStatus: 500, error: errorMessage(error) })
      return result
    }
  }

  /** One launch verb: parse, role, admission, then the cap and queue. A repeat of a press (same row and requestId) answers the first press's row. */
  const run = async (op: LaunchOp, data: unknown, params: Params): Promise<PageRow> => {
    const key = decodeURIComponent(recordId(params))
    const parsed = parseActionRequest({ ...(typeof data === 'object' && data !== null ? data : {}), op })
    if (!parsed.ok) throw new BadRequest(parsed.error)
    const ackEarly = typeof data === 'object' && data !== null && (data as { ackEarly?: unknown }).ackEarly === true
    const first = parsed.request.requestId === undefined ? undefined : pressed.get(`${key}\n${parsed.request.requestId}`)
    if (first !== undefined) return first
    const press = (async (): Promise<PageRow> => {
      const queued = op === 'start-now' ? await writes().queuedPress(key) : undefined
      // docketship#2288: the launch runner's in-process flags (an HTTP request cannot set a param): `unsettled` skips the Fix admission its pick already did, `admitOnly` runs admission and launches nothing, and `instanceId` is the provider instance its rule picked (docketship#3804).
      const flags = params as { unsettled?: boolean; admitOnly?: boolean; instanceId?: string; escalation?: string }
      const bypass = op === 'fix' && flags.unsettled === true
      const { row, option, body } = await admitted(key, parsed.request, queued, bypass)
      if (flags.admitOnly === true) return answered(key, params)
      // The bridge's `start-now` case (src/app/actions.ts): a row with no queued press runs a Start past the cap, which is what its Start now button (listed after Start) offers.
      const base = queued ?? (op === 'start-now' ? { ...body, op: 'start' as const } : body)
      let launchOp: SpecOp
      let storedSandbox: 'none' | 'container' | undefined
      // docketship#2470: a Retry that queued at the cap drains as `start-now`, so the press that names the retry is the queued one (`base`), not this verb's body.
      if (base.op === 'retry') {
        // A `not-listed` failure records no error code (src/core/model.ts:276), so the launch the row reads as failed counts too.
        const failedThreadId = row.state.kind === 'busy' && row.state.work.kind === 'failed' ? row.state.work.launch.threadId : null
        const record = [...deps.ledger().launches, ...(deps.ledger().foreign ?? [])]
          .filter((l) => l.subjectKey === row.key && l.dismissedAt === null && (l.errorCode !== null || l.threadId === failedThreadId))
          .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0]
        // docketship#2744: a failed cleanup launch ran no work and has no brief of its own to repeat; Retry dismisses it (as `dismiss` does), and the next cleanup pass covers the row again.
        if (record?.kind === 'cleanup' && record.errorCode !== null) {
          await writes().dismissLaunch(row.key, record.threadId, deps.now().toISOString())
          return answered(key, params)
        }
        const retryOp = record === undefined ? undefined : RETRY_OP[record.kind]
        if (retryOp === undefined) throw new Conflict(`${row.key} has no failed launch to retry`)
        launchOp = retryOp
        storedSandbox = sandboxOf((record?.args as { sandbox?: unknown } | undefined)?.sandbox)
      } else launchOp = base.op === 'start-now' ? 'start' : (base.op as SpecOp)
      // docketship#2468: a PR or env row has no issue url, so the story start brief cannot render for it; as the bridge's `fixerForRow` (src/app/actions.ts), Start and Start new launch the row's Fix.
      if ((launchOp === 'start' || launchOp === 'start-new') && (option.kind === 'pr' || option.kind === 'env')) launchOp = 'fix'
      if (launchOp === 'fix' && deps.gh === undefined) throw new Unavailable('This hub has no gh login for the Fix brief')
      // docketship#3266: Discuss in T3 on a card whose row has a thread answers that row, whose `threadUrl` the page opens; it launches nothing. A card with none starts a discussion thread below.
      if (launchOp === 'discuss' && currentThreadIdOf(row) !== null) return answered(key, params)
      // Answer with text to a thread that is running goes to it as a message (the bridge's `createTurnSender` on a live thread).
      if (launchOp === 'answer-with-text' && 'text' in base) {
        const threadId = currentThreadIdOf(row)
        if (threadId !== null && row.state.kind === 'busy') {
          await deps.link.command(threadId, 'message', `${base.text}\n\n${ANSWER_FOOTER}`)
          return answered(key, params)
        }
      }
      // A press that sends `ackEarly: true` (the page does) is answered once the launch record is written; any other caller (the launch runner, a script) waits for the agent and gets its result.
      let acked: () => void = () => {}
      const early = new Promise<'acked'>((resolve) => {
        acked = () => resolve('acked')
      })
      const launchRun = withStartCap(key, { row, option }, async () => {
        const again = await admitted(key, parsed.request, queued, bypass)
        return { row: again.row, option: again.option }
      }, base, launchOp, { bypassed: op === 'start-now' }, { ...(ackEarly ? { onRecorded: acked } : {}), ...(flags.instanceId === undefined ? {} : { instanceId: flags.instanceId }), ...(flags.escalation === undefined ? {} : { escalation: flags.escalation }), ...(bypass ? { pastEndedThread: true } : {}), ...(storedSandbox === undefined ? {} : { sandbox: storedSandbox }) })
      const first = await Promise.race([launchRun.then((launched) => ({ launched })), early])
      if (first === 'acked') {
        // The launch's failure is already on the row (`launchNow` records it); this only keeps the rejection handled and logs it.
        void launchRun
          .then(async (launched) => {
            if (launched === undefined) return
            options.storyChanged?.(row.repo)
            if (LAUNCH_SPEC[launchOp].focus) await focusThread(launched, key)
          })
          .catch((error: unknown) => deps.log?.(`launch ${key}: failed after the press was answered: ${errorMessage(error)}`))
        return answered(key, params)
      }
      const { launched } = first
      if (launched !== undefined) options.storyChanged?.(row.repo)
      return answered(key, params, launched !== undefined && LAUNCH_SPEC[launchOp].focus ? await focusThread(launched, key) : launched)
    })()
    if (parsed.request.requestId !== undefined) {
      const id = `${key}\n${parsed.request.requestId}`
      pressed.set(id, press)
      // A failed press may be repeated; only an answered one is remembered.
      press.catch(() => pressed.delete(id))
    }
    return press
  }

  /**
   * docketship#4101, reqts/parallel-attempts.md: the group's budget check. It reads the current window and opens none, though every other press of the owner's opens one: a new window would
   * give any group room. A story whose budget is spent is parked as `check` parks it. A budget that cannot be read lets the group launch, with a log line, as `budgetGate` does.
   */
  const roomForGroup = async (story: string, n: number): Promise<void> => {
    const budget = options.storyBudget
    if (budget === undefined) return
    let refusal: string | undefined
    try {
      const hit = await budget.check(story, 'launch')
      if (hit !== null) refusal = `${describeHit(hit)}; the story is parked for ${ownerName()}`
      else {
        const left = budget.limits.launches - (await budget.spend(story)).launches
        if (n > left) refusal = `the story budget lacks room: needs ${n} launches, ${left} left; nothing was launched`
      }
    } catch (error) {
      deps.log?.(`story budget for ${story} not read, start-attempts goes ahead: ${errorMessage(error)}`)
    }
    if (refusal !== undefined) throw new Conflict(`${story.slice('story:'.length)}: ${refusal}`)
  }

  /**
   * A group starts wherever Start or Start new is listed: the story's work is `none` or `ended`. A group that is running or comparing lists neither. A queued Start would drain into
   * the group's story, so it is refused too.
   */
  const admittedForGroup = async (key: string): Promise<{ row: PageRow; option: ActionTarget }> => {
    await refuse('start')
    const row = await deps.fresh(encodeURIComponent(key))
    if (row.kind !== 'story') throw new Conflict(`${key} is a ${row.kind} row; only a story starts attempts`)
    const listed = (['start', 'start-new'] as const).find((op) => row.presentation.actions.some((a) => a.op === op))
    if (listed === undefined) throw new Conflict(row.attempts === undefined ? `start is not available on this row` : `${key} already has an attempt group (${row.presentation.label}); nothing was launched`)
    const result = admit(row, { subject: row.key, op: listed })
    if (!result.ok) throw new Conflict(result.reason)
    if ((await writes().queuedPress(key)) !== undefined) throw new Conflict(`${key} has a queued Start; cancel it before starting attempts`)
    const sources = await deps.sources()
    const option = actionTargetOfRow(row, { project: '', github: sources.github, policy: sources.policy, ladderIdOf: () => row.ladderId, launches: [...deps.ledger().launches, ...(deps.ledger().foreign ?? [])], automation: deps.ledger().automation })
    if (parseIssueUrl(option.url, 'github-exact') === null) throw new Conflict(`start-attempts needs the row's issue url, and ${row.key} has none (url: ${option.url ?? 'none'})`)
    return { row, option }
  }

  /**
   * Launches the N attempts of one group and resolves once each attempt's record is written, so the group is durable and the row shows every sub-row; the launches finish behind it. An
   * attempt that fails after its record is written reads failed on its own sub-row. One that fails before is recorded as failed, unless all of them did, which is the press's failure.
   */
  const launchGroup = async (row: PageRow, option: ActionTarget, press: Pick<ActionBody, 'op'> & { environmentId?: string; runtimeMode?: string }, models: readonly SelectedModel[]): Promise<void> => {
    const group = deps.newId()
    const startedAt = deps.now().toISOString()
    // docketship#4211: an earlier group's branches hold its commits, so this group takes the first generation whose branches no earlier attempt used.
    const generation = attemptGeneration(row.key, worktreeNames(option, 'story'), models.length, [...deps.ledger().launches, ...(deps.ledger().foreign ?? [])])
    const attempts = models.map((modelSelection, i) => {
      const attempt = { group, story: row.key, index: i + 1, count: models.length, startedAt, generation }
      const subject = attemptSubject(row.key, attempt.index)
      let written: () => void = () => {}
      const recorded = new Promise<void>((resolve) => {
        written = resolve
      })
      const body = { op: 'start', modelSelection, ...(press.environmentId === undefined ? {} : { environmentId: press.environmentId }), ...(press.runtimeMode === undefined ? {} : { runtimeMode: press.runtimeMode }) } as ActionBody
      const done = launchNow({ key: subject, repo: row.repo }, option, body, 'start', { attempt, onRecorded: written }).then((result) => recordLaunches([row.key], result))
      return { attempt, subject, modelSelection, done, first: Promise.race([recorded, done]) }
    })
    const outcomes = await Promise.allSettled(attempts.map((a) => a.first))
    const unrecorded = outcomes.flatMap((outcome, i) => (outcome.status === 'rejected' ? [{ ...attempts[i]!, reason: outcome.reason as unknown }] : []))
    if (unrecorded.length === attempts.length) throw unrecorded[0]!.reason
    for (const { attempt, subject, modelSelection, reason } of unrecorded) {
      const at = deps.now().toISOString()
      const { branch } = attemptNames(worktreeNames(option, 'story'), attempt.index, attempt.generation)
      await putLaunch({ threadId: threadIdFor(subject, deps.newId()), subjectKey: subject, kind: 'start', createdAt: at, attempts: 1, attemptedAt: at, errorCode: failureCodeOf(reason), errorText: errorMessage(reason), args: { attempt: { ...attempt, model: modelSelection.model, instanceId: modelSelection.instanceId, branch } } })
    }
    void Promise.allSettled(attempts.map((a) => a.done)).then((results) => {
      for (const [i, result] of results.entries()) if (result.status === 'rejected') deps.log?.(`launch ${attempts[i]!.subject}: failed: ${errorMessage(result.reason)}`)
      options.storyChanged?.(row.repo)
    })
  }

  /** `POST /api/rows/{id}:start-attempts`. The caller holds the repo's lock, so a second press reads the first press's group. The thread cap takes the whole group or none of it: a group is never queued. */
  const startAttempts = async (data: unknown, params: Params): Promise<PageRow> => {
    const key = decodeURIComponent(recordId(params))
    const parsed = serviceSchemas.rows['start-attempts'].data.safeParse(data)
    if (!parsed.success) throw new BadRequest(parsed.error.issues[0]?.message ?? 'invalid body', { issues: parsed.error.issues })
    const { models, requestId, environmentId, runtimeMode } = parsed.data
    const replay = requestId === undefined ? undefined : pressed.get(`${key}\n${requestId}`)
    if (replay !== undefined) return replay
    const press = (async (): Promise<PageRow> => {
      // Every model is checked before anything launches, so a bad third model leaves no group of two.
      const { row: first } = await admittedForGroup(key)
      for (const modelSelection of models) {
        const problem = modelProblem(first.repo, await anyAccountResolved({ modelSelection }))
        if (problem !== null) throw new BadRequest(problem)
      }
      const cap = await capFor(first.repo, environmentId)
      const release = await acquireSlot()
      // docketship#5333: the slot covers the admission; it is given back before the group launches, which counts as in flight meanwhile.
      const giveSlot = once(release)
      let flying = false
      try {
        const { row, option } = await admittedForGroup(key)
        // docketship#4211: `runningNow` drops a finished launch's entry once the rows show the thread or 2 minutes pass, so it runs before the check below. Checked first, a quiet hub kept the entry of the
        // first group and refused every later group on the story.
        const free = Math.max(0, cap - (await runningNow({ view: deps.running, launching, key, waiting: false, now: deps.now().getTime() })))
        if ((launching.get(key)?.doneAt ?? null) !== null) throw new Conflict(`${key} was launched a moment ago and its thread is not listed yet`)
        if (models.length > free) throw new Conflict(`needs ${models.length} thread slots, ${free} free under the cap of ${cap}; nothing was launched`)
        if (await autoLaunchHeld(row, environmentId)) throw new Conflict(`no machine has room for ${models.length} more threads; nothing was launched`)
        await roomForGroup(key, models.length)
        if ((launching.get(key)?.inFlight ?? 0) > 0) throw new Conflict(`${key} is launching; wait for its answer`)
        markInFlight(key, models.length)
        flying = true
        giveSlot()
        const outcome = await writes().effects.run({ subject: key, kind: 'launch', instance: `press:${requestId ?? deps.newId()}` }, () => launchGroup(row, option, { op: 'start', ...(environmentId === undefined ? {} : { environmentId }), ...(runtimeMode === undefined ? {} : { runtimeMode }) }, models))
        if (!outcome.ran) throw outcome.reason === 'held' ? new Conflict(`this press already launched: ${outcome.detail}`) : new Unavailable(`The shared state store is down, so this hub launches nothing: ${outcome.detail}`)
        launching.set(key, { claims: 0, doneAt: deps.now().getTime() })
        // The repo lock is given back at the first send to an agent, so the rows read the whole group before the next press is admitted under the slot.
        await deps.settle?.()
      } finally {
        if (flying) clearInFlight(key)
        giveSlot()
      }
      return answered(key, params)
    })()
    if (requestId !== undefined) {
      const id = `${key}\n${requestId}`
      pressed.set(id, press)
      press.catch(() => pressed.delete(id))
    }
    return press
  }

  /**
   * docketship#4212: the attempt a `relaunch-attempt` press names, with the launch record that carries its group. The attempt's thread must have ended on a quota error: any other ending has its own
   * rule, and a live thread must not get a second one on its branch.
   */
  const admittedForRelaunch = async (key: string, index: number): Promise<{ row: PageRow; option: ActionTarget; attempt: AttemptLaunch; subject: string }> => {
    await refuse('start-new')
    const row = await deps.fresh(encodeURIComponent(key))
    if (row.kind !== 'story') throw new Conflict(`${key} is a ${row.kind} row; only a story has attempts`)
    const member = row.attempts?.find((a) => a.index === index)
    if (member === undefined) throw new Conflict(`${key} has no attempt ${index}${row.attempts === undefined ? ' (it has no attempt group)' : ''}`)
    // docketship#4724: a group the owner kept or a budget stop abandoned has decided its attempts; a relaunch would run a discarded one and spend a story launch.
    const decided = storedDecisionOf(row.attempts ?? [])
    if (decided !== null) throw new Conflict(`the attempt group of ${key} is ${decided}; attempt ${index} is not relaunched, and nothing was launched`)
    const { work } = member
    if (work.kind !== 'ended' || work.ending.kind !== 'errored' || work.ending.reason !== 'quota') throw new Conflict(`attempt ${index} of ${key} has not ended on a quota error; nothing was launched`)
    const launch = [...deps.ledger().launches, ...(deps.ledger().foreign ?? [])].find((l) => l.threadId === member.threadId)
    const attempt = launch === undefined ? null : attemptOf(launch)
    if (attempt === null) throw new Conflict(`attempt ${index} of ${key} has no launch record naming its group; nothing was launched`)
    const sources = await deps.sources()
    const option = actionTargetOfRow(row, { project: '', github: sources.github, policy: sources.policy, ladderIdOf: () => row.ladderId, launches: [...deps.ledger().launches, ...(deps.ledger().foreign ?? [])], automation: deps.ledger().automation })
    if (parseIssueUrl(option.url, 'github-exact') === null) throw new Conflict(`relaunch-attempt needs the row's issue url, and ${row.key} has none (url: ${option.url ?? 'none'})`)
    return { row, option, attempt, subject: member.subject }
  }

  /**
   * The model an attempt runs again on: the model it ran on, whatever account has room (docketship#4673). Candidates, in order: `ruleInstanceId` (the account the quota rule picked), `ranOn` (the instance
   * the attempt's launch record names), then every instance that lists the model. The first that lists the model and has room wins; with none that has room, the first that lists it; with none that
   * lists it, the repo's default instance. The attempt's model never changes.
   */
  const relaunchSelection = (repo: string, model: string, ruleInstanceId: string | undefined, ranOn: string | undefined): SelectedModel => {
    const providers = options.config.providers
    const listing = (id: string): boolean => validateModelSelection(providers, { instanceId: id, model }) === null
    const listed = [ruleInstanceId, ranOn, ...providers.map((p) => p.instanceId)].filter((id): id is string => id !== undefined && listing(id))
    const claudeInstances = providers.map((p) => p.instanceId).filter((id) => laneOfInstance(id) === 'claude')
    const chosen = relaunchInstanceOf({ candidates: listed, automation: deps.ledger().automation, now: deps.now(), claudeInstances }) ?? settingsOf(repo).modelSelection.instanceId
    return { instanceId: chosen, model }
  }

  /**
   * `POST /api/rows/{id}:relaunch-attempt`. One attempt of the story's group whose thread ended on a quota error starts again: a new thread under the same attempt subject, branch, group and model, and one launch
   * counted against the story. The group keeps its attempts: the newest launch record of an index is that attempt's thread (`currentGroup`). The caller holds the repo's lock. An attempt is never queued: a press over the
   * thread cap answers 409, and the quota rule picks it again at the next tick unless its record spent the try.
   */
  const relaunchAttempt = async (data: unknown, params: Params): Promise<PageRow> => {
    const key = decodeURIComponent(recordId(params))
    const parsed = serviceSchemas.rows['relaunch-attempt'].data.safeParse(data)
    if (!parsed.success) throw new BadRequest(parsed.error.issues[0]?.message ?? 'invalid body', { issues: parsed.error.issues })
    const { index, requestId, autostart } = parsed.data
    const flags = params as { admitOnly?: boolean; instanceId?: string }
    const replay = requestId === undefined ? undefined : pressed.get(`${key}\n${requestId}`)
    if (replay !== undefined) return replay
    const press = (async (): Promise<PageRow> => {
      const first = await admittedForRelaunch(key, index)
      if (flags.admitOnly === true) return answered(key, params)
      const cap = await capFor(first.row.repo, undefined)
      const release = await acquireSlot()
      // docketship#5333: the slot covers the admission; it is given back before the thread launches, which counts as in flight meanwhile.
      const giveSlot = once(release)
      let flying: string | undefined
      try {
        const { row, option, attempt, subject } = await admittedForRelaunch(key, index)
        if ((launching.get(subject)?.doneAt ?? null) !== null) throw new Conflict(`${subject} was launched a moment ago and its thread is not listed yet`)
        if ((await runningNow({ view: deps.running, launching, key: subject, waiting: false, now: deps.now().getTime() })) >= cap) throw nothingLaunched(`no thread slot is free under the cap of ${cap}; nothing was launched`)
        if (await autoLaunchHeld(row, undefined)) throw nothingLaunched(`no machine has room for another thread; nothing was launched`)
        const body = { op: 'start', modelSelection: relaunchSelection(row.repo, attempt.model, flags.instanceId, attempt.instanceId), ...(autostart === true ? { autostart: true } : {}) } as ActionBody
        const stories = await budgetGate(key, body)
        if ((launching.get(subject)?.inFlight ?? 0) > 0) throw new Conflict(`${subject} is launching; wait for its answer`)
        markInFlight(subject, 1)
        flying = subject
        giveSlot()
        const launch = async (): Promise<void> => {
          const result = await launchNow({ key: subject, repo: row.repo }, option, body, 'start', { attempt: { group: attempt.group, story: attempt.story, index: attempt.index, count: attempt.count, startedAt: attempt.startedAt, ...(attempt.generation === undefined ? {} : { generation: attempt.generation }) } })
          if (result.existing !== true) await recordLaunches(stories, result)
        }
        if (autostart === true) await launch()
        else {
          const outcome = await writes().effects.run({ subject: subject, kind: 'launch', instance: `press:${requestId ?? deps.newId()}` }, launch)
          if (!outcome.ran) throw outcome.reason === 'held' ? new Conflict(`this press already launched: ${outcome.detail}`) : new Unavailable(`The shared state store is down, so this hub launches nothing: ${outcome.detail}`)
        }
        launching.set(subject, { claims: 0, doneAt: deps.now().getTime() })
        options.storyChanged?.(row.repo)
        await deps.settle?.()
      } finally {
        if (flying !== undefined) clearInFlight(flying)
        giveSlot()
      }
      return answered(key, params)
    })()
    if (requestId !== undefined) {
      const id = `${key}\n${requestId}`
      pressed.set(id, press)
      press.catch(() => pressed.delete(id))
    }
    return press
  }

  /**
   * docketship#2362: an error toast's Fix (`POST /api/system:fix-error`), as the bridge's `/api/errors/fix`: a thread in the docketship checkout with no row. It runs no admission, takes no start slot and
   * counts no story budget, as the bridge's route did; a live thread already on the toast's branch answers the press instead of a second launch. The caller holds the repo's lock.
   */
  const fixError = async (data: unknown): Promise<LaunchAnswer> => {
    const parsed = serviceSchemas.system['fix-error'].data.safeParse(data)
    if (!parsed.success) throw new BadRequest(parsed.error.issues[0]?.message ?? 'invalid body', { issues: parsed.error.issues })
    const repo = deps.repoNamed(ownRepo())
    if (repo === undefined) throw new Conflict(`this hub serves no GitHub repo ${ownRepo()}`)
    const option = errorFixTarget(parsed.data, '')
    const launched = await launchNow({ key: option.id, repo }, option, { op: 'fix' }, 'fix')
    options.storyChanged?.(repo)
    return launched
  }

  /**
   * docketship#2984: a tap on an orange pace chip (`POST /api/env:ask-why`). The thread investigates one change and belongs to no story, so it has no row, no launch record, no queue slot and no story
   * budget, like an error toast's Fix. It runs in the docketship checkout on the default machine, on the config's default model, and its first message is the brief the page built. The caller holds the repo's lock.
   */
  const askWhy = async (data: unknown): Promise<{ threadId: string; threadUrl: string | null }> => {
    const parsed = serviceSchemas.env['ask-why'].data.safeParse(data)
    if (!parsed.success) throw new BadRequest(parsed.error.issues[0]?.message ?? 'invalid body', { issues: parsed.error.issues })
    const repo = deps.repoNamed(ownRepo())
    if (repo === undefined) throw new Conflict(`this hub serves no GitHub repo ${ownRepo()}`)
    const { brief } = parsed.data
    const machine = options.defaultMachine
    const settings = settingsOf(repo)
    const oneLine = brief.replace(/\s+/g, ' ')
    const title = `Ask why: ${oneLine.length > 70 ? `${oneLine.slice(0, 69)}…` : oneLine}`
    const id = `ask-why-${deps.newId().slice(0, 8)}`
    const { branch } = worktreeNames({ id, title }, ASK_WHY_PREFIX)
    const reply = await deps.link.launchOn(machine, {
      title,
      brief,
      modelSelection: wireOf(settings.modelSelection),
      runtimeMode: settings.runtimeMode,
      interactionMode: settings.interactionMode,
      worktree: { strategy: 'new', ...(settings.baseBranch === undefined ? {} : { baseBranch: settings.baseBranch }), branch, prepare: { repo, id, title, branchPrefix: ASK_WHY_PREFIX } },
    })
    const threadId = reply.threadId ?? reply.launch?.threadId
    if (threadId === undefined) throw new Unavailable(`The agent of machine ${machine} started no thread for the Ask-why brief`)
    options.onLaunched?.(machine)
    // docketship#5321: the link opens the thread in the launching machine's T3, as a row's `threadUrl` does.
    const environmentId = deps.link.t3EnvironmentIds?.()[machine]
    return { threadId, threadUrl: environmentId === undefined ? null : threadUrl(environmentId, threadId) }
  }

  /** `start-now` takes the press out of the queue under its claim once it launched; the others have no queued press. */
  const startNow = async (data: unknown, params: Params): Promise<PageRow> => {
    const key = decodeURIComponent(recordId(params))
    return writes().withPressClaim(key, () => run('start-now', data, params), true)
  }

  /**
   * docketship#2288: the repo's cleanup thread, started on the oldest covered story's row (the bridge's `cleanupOption`). The caller is the launch runner, in this process: `data.cleanup` lists the covered
   * stories and the launch record keeps them in its args. As the bridge, it takes a slot like a Start and its story budget, and runs no admission of its own.
   */
  const cleanup = async (data: unknown, params: Params): Promise<PageRow> => {
    const key = decodeURIComponent(recordId(params))
    const rows = (typeof data === 'object' && data !== null && 'cleanup' in data && Array.isArray(data.cleanup) ? data.cleanup : []) as CleanupRow[]
    if (rows.length === 0) throw new BadRequest('A cleanup launch names the stories it covers')
    const body: ActionBody = { op: 'start', autostart: true }
    const first = await admitted(key, body, undefined, true)
    const title = `Clean up ${rows.length} story record${rows.length === 1 ? '' : 's'} in ${first.row.repo}`
    const launched = await withStartCap(key, { row: first.row, option: { ...first.option, title } }, async () => {
      const again = await admitted(key, body, undefined, true)
      return { row: again.row, option: { ...again.option, title } }
    }, body, 'cleanup', { bypassed: false }, { cleanup: rows })
    if (launched !== undefined) options.storyChanged?.(first.row.repo)
    return answered(key, params, launched)
  }

  /**
   * docketship#4855: a lesson's promote thread. A lesson is no story, so it has no admission, queue slot or story budget; the launch runner, in this process, is the only caller and has already
   * taken its autostart slot.
   */
  const promoteThread = async (plan: PromoteThreadPlan): Promise<LaunchAnswer> => {
    const option: ActionTarget = { id: `lesson:${plan.id}`, project: '', rung: 'story', title: plan.title, status: 'active', parentId: null, blockedBy: [] }
    const launched = await launchNow({ key: `lesson:${plan.id}`, repo: plan.repo }, option, { op: 'start', autostart: true }, 'promote', { promote: plan })
    options.storyChanged?.(plan.repo)
    return launched
  }

  /**
   * docketship#409: an audit's thread for a repo whose score drifted. Like Ask-why it is a launch with no row, started on the default machine; unlike Ask-why it works in the drifted repo's own checkout,
   * on the branch the plan names. The launch runner's drift pass, in this process, is the only caller and has already checked its limits.
   */
  const auditThread = async (plan: AuditLaunchPlan): Promise<{ threadId: string }> => {
    const repo = deps.repoNamed(plan.repo)
    if (repo === undefined) throw new Conflict(`this hub serves no GitHub repo ${plan.repo}`)
    const machine = options.defaultMachine
    const settings = settingsOf(repo)
    const id = `${plan.audit}-${plan.day.replaceAll('-', '')}`
    const reply = await deps.link.launchOn(machine, {
      title: plan.title,
      brief: plan.brief,
      modelSelection: wireOf(settings.modelSelection),
      runtimeMode: settings.runtimeMode,
      interactionMode: settings.interactionMode,
      worktree: { strategy: 'new', ...(settings.baseBranch === undefined ? {} : { baseBranch: settings.baseBranch }), branch: plan.branch, prepare: { repo, id, title: repo, branchPrefix: 'audit' } },
    })
    const threadId = reply.threadId ?? reply.launch?.threadId
    if (threadId === undefined) throw new Unavailable(`The agent of machine ${machine} started no thread for the ${plan.audit} audit of ${repo}`)
    options.onLaunched?.(machine)
    return { threadId }
  }

  const verbs = Object.fromEntries(ROW_LAUNCH_VERBS.filter((v) => v !== 'start-now' && v !== 'start-attempts' && v !== 'relaunch-attempt').map((v) => [v, (data: unknown, params: Params) => run(v as LaunchOp, data, params)]))
  return { ...verbs, cleanup, promoteThread, auditThread, fixError, askWhy, 'start-attempts': startAttempts, 'relaunch-attempt': relaunchAttempt, 'start-now': startNow, approve: (data: unknown, params: Params) => run('approve', data, params) }
}

/** True when the row's the owner step is a label approval: `approve` then belongs to the GitHub block. */
export const isLabelApproval = (row: PageRow, github: GithubSnapshot, policy: PolicySnapshot): boolean => {
  const pr = github.prs.find((p) => p.key === row.key)
  return jamesStep(row.state, policy.repos[row.repo.toLowerCase()] ?? DEFAULT_REPO_POLICY, { kind: row.kind, number: row.number, closesIssue: (pr?.closes.length ?? 0) > 0 })?.kind === 'approve'
}

