import { ports } from '../ports/index.js'
import { z } from 'zod'
import { configBlockOf } from '../core/config-block.js'
import { internalFailureText, isProgrammingError } from '../core/internal-failure.js'
import { existsSync } from 'node:fs'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { basename, isAbsolute, join } from 'node:path'
import type { FollowUpModel, ModelRef } from './follow-up-model.js'
import { settingsFor, type Config, type ThreadSettings } from '../config/config.js'
import { resolveProviders } from '../t3/provider-cache.js'
import type { SelectedModel, Selection } from '../model-select/index.js'
import { pickLaunchModel } from './model-pick.js'
import type { ActionTarget } from '../../packages/hub/src/rows/action-target.js'
import { normalizeProject } from '../config/project-path.js'
import type { T3Client, T3Shell } from '../t3/client.js'
import { T3Error } from '../t3/errors.js'
import { fallbackSelections, retryOnDisabledInstance } from '../t3/provider-fallback.js'
import type { ModelPolicyResult } from '../config/model-policy.js'
import { subjectKey, type History, type RepoPolicyLine } from '../templates/context-bundle.js'
import type { ThreadContext } from './thread-context.js'
import { prepareWorktree, targetDir, worktreeDir, worktreeNames, writeThreadMarker, type GitRunner, type WorktreeTarget } from './worktree.js'
import type { LaunchThreadInput, LaunchThreadResult } from '../t3/rpc.js'
import { LaunchFailure, type AttemptFn, type AttemptTiming, type LaunchPlan, type LaunchScope, type Launcher } from './launcher.js'
import type { LaunchKind, LaunchRecord } from '../core/model.js'
import type { CleanupRow } from './autostart.js'
import { launcherFor, launchShellRead, liveThreadBoundTo, noProject } from './default-launcher.js'
import { FULL_PROFILE, profileFor, type ProviderProfile } from '../core/provider-profile.js'
import type { TemplateSource } from '../templates/template-source.js'
import type { GitHubPort } from '../ports/index.js'
import { errorMessage } from '../util/errors.js'
import { threadTitleFor } from '../core/thread-title.js'

// SPEND-8: which runner a Start thread uses.
export interface RunnerRoute {
  runner: 'local'
  reason: string
}

/** A start request's chosen model and/or runtime mode, overriding the project config default (PICKER-14). */
export interface StartOverrides {
  modelSelection?: ThreadSettings['modelSelection']
  runtimeMode?: ThreadSettings['runtimeMode']
  /** docketship#724: the bridge's autostart tick pressed this Start, not a person. */
  autostart?: true
  /** #804: the page's Auto choice; the launch runs `deps.modelSelect` like an autostart does. An explicit `modelSelection` wins. */
  modelMode?: 'auto'
  /** A Run press on a quota-ended row: the Auto pick re-reads usage, skips the recorded quota block, and may overflow to OpenRouter. */
  quotaRerun?: true
  /** ENV-3 (#743): the T3 environment the thread runs on. Absent or `local` means the bridge's own T3 and a worktree the bridge creates. */
  environmentId?: string
  /** docketship#1076: the capability profile of the provider the launch resolved. Set by the launch after it picks the model; absent means a Claude brief. */
  profile?: ProviderProfile
  /** docketship#838: the stories a cleanup thread covers. The ledger reads their keys back as the launch's `covers`. */
  cleanup?: CleanupRow[]
}

/** docketship#734: picks the model of an autostarted Start; absent means an autostart uses the repo's configured model. */
export type AutoModelSelect = (input: { repo: string; number: number; title: string; tier?: 'daily'; rerun?: true }) => Promise<Selection>

export interface StarterDeps {
  t3: T3Client
  config: Config
  git: GitRunner
  newId(): string
  now(): string
  /** SPEND-8: picks the runner for a Start; absent means every Start runs on T3. */
  route?(root: string): Promise<RunnerRoute>
  /** #96: the model the repo's registry entry names; absent means a Start without an override uses the config default. */
  modelPolicy?(root: string): Promise<ModelPolicyResult>
  /** INBOX-11: the thread -> subject record and settled-thread history; absent means no bundle and no write. */
  threads?: ThreadContext
  /** INBOX-8 (#27): reads failing checks and merged PRs at click time for a Fix thread; absent means the message says the reads were not wired. */
  gh?: Pick<GitHubPort, 'run'>
  /** BRIEF-6 (#535): the repo's resolved policy (`owner/name` in, `undefined` for a repo the registry lacks), read at launch for the brief's Policy line; absent means no Policy line. */
  repoPolicy?(repo: string, labels?: readonly string[]): RepoPolicyLine | undefined
  /** BRIEF-2 (#104): the personal copy and the repo's committed template that replace a default; absent means every action renders its default. */
  templates?: TemplateSource
  /** Issue #59: the wait between shell reads while confirming a launched thread; tests pass a no-op. */
  sleep?(ms: number): Promise<void>
  /**
   * #311: the one launcher every button shares, so one repo lock and one ledger order all launches. Absent means this starter
   * builds its own over an in-memory ledger (a test, or a bridge that does not persist launches).
   */
  launcher?: Launcher
  /** #311: one line per launch attempt naming how long each step took; defaults to `console.info`. */
  timing?(line: string): void
  /** docketship#734: the tier -> lane -> model selector an autostarted Start runs; a clicked Start never calls it. */
  modelSelect?: AutoModelSelect
  /** #813: the model a follow-up to an existing thread runs with (the Answer to a live thread); absent or undefined leaves the thread on its launch model. */
  followUpModel?: FollowUpModel
}

/** #517: the steps of one launch attempt, in the order they run; `record` runs in the launcher before the attempt. */
const STEP_NAMES = ['record', 'protocol', 'shell', 'policy', 'worktree', 'marker', 'brief', 'launch', 'listed'] as const
type StepName = (typeof STEP_NAMES)[number]

/** Issue #59: how many times, and how far apart, the starter reads T3's shell for a thread it just launched. */
const CONFIRM_READS = 10
const CONFIRM_INTERVAL_MS = 300
const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Issue #59, #311: how long T3's shell took to list `threadId`, or `null` when it never did within the reads. An unlisted thread is not an error
 * here: the launch record's phase reads `failed: not-listed` once the listed deadline passes, and a Start or Retry then reuses the same ids.
 */
async function timeListing(deps: StarterDeps, t3: T3Client, threadId: string): Promise<number | null> {
  const sleep = deps.sleep ?? realSleep
  const began = ports().clock.now()
  for (let read = 1; read <= CONFIRM_READS; read++) {
    const shell = await t3.shell()
    if (shell.threads.some((t) => t.id === threadId)) return ports().clock.now() - began
    if (read < CONFIRM_READS) await sleep(CONFIRM_INTERVAL_MS)
  }
  return null
}

/** A started thread's id; `existing` is true when a thread already owned the option's worktree and nothing was started (PICKER-41). */
export interface ThreadResult {
  threadId: string
  existing?: true
  /** PICKER-71: the route sets this on an existing thread once T3 was told to show it; the starters never set it. */
  opened?: true
  /** SPEND-8: which runner a Start used; absent on answer and review threads, which are always local. */
  runner?: 'local'
  /** SPEND-8: why that runner was picked. */
  reason?: string
  /** #96: the model a fresh T3 launch ran and where it came from. */
  model?: { instanceId: string; model: string; source: 'override' | 'policy' | 'config' | 'auto'; policyMiss?: string; tier?: string; lane?: string }
}

/** CONFIG-234: true when `root` is a directory under the bridge's own clones dir (`<stateDir>/clones`), never a user's local checkout. */
function isBridgeClone(config: Config, root: string): boolean {
  return root.startsWith(`${normalizeProject(join(config.stateDir, 'clones'))}/`)
}

/**
 * CONFIG-234: registers the bridge clone `root` as a T3 project, so a repo with no local checkout starts without
 * the user adding the clone dir in T3 Code by hand. Only paths under the clones dir qualify.
 */
async function registerClone(deps: StarterDeps, root: string): Promise<ShellProject> {
  if (!isBridgeClone(deps.config, root)) throw new T3Error(`no T3 project has workspaceRoot ${root}`)
  const projectId = deps.newId()
  await deps.t3.createProject({ commandId: deps.newId(), projectId, title: basename(root), workspaceRoot: root, createdAt: deps.now() })
  return { id: projectId, workspaceRoot: root }
}

type ShellProject = T3Shell['projects'][number]

/** INBOX-11: builds the first message; `history` is undefined when the bridge keeps no thread record. */
export type MessageFor = (option: ActionTarget, history: History | undefined, overrides?: StartOverrides) => string | Promise<string>

/** INBOX-11: a failed thread_subject write loses history for the thread, never the launch. */
function recordSubject(deps: StarterDeps, threadId: string, option: ActionTarget): void {
  try {
    deps.threads?.record(threadId, option, deps.now())
  } catch (error) {
    console.warn(`thread_subject write failed for thread ${threadId} (${subjectKey(option)}): ${errorMessage(error)}`)
  }
}

/** What one button's launch needs beyond the shared sequence: its kind, its branch prefix, its brief, and its hooks. */
interface RunnerSpec {
  kind: LaunchKind
  messageFor: MessageFor
  branchPrefix: string
  routed?: boolean
  onLaunched?: (option: ActionTarget, threadId: string) => void
  // INBOX-8 (#27): names the worktree and branch directly (a PR's own head branch, or fix/<env-branch>-<sha7>).
  targetFor?: (option: ActionTarget) => WorktreeTarget | undefined
  /** #313: a Start new launches fresh, so an ended thread that was never settled does not answer the click. */
  fresh?: boolean
}

/** #311: what a launch record stores in `args_json` so a repeat of steps 4 and 5 rebuilds the same launch. */
interface LaunchArgs {
  option: ActionTarget
  overrides: StartOverrides
}

/**
 * docketship#1929: the stored option is parsed through the current `ActionTarget` shape. A record written before #1198 (5962d0c8a) holds the
 * open blockers in `after` and has no `blockedBy`; `after` maps to `blockedBy`, and a missing array defaults to empty.
 */
const storedOptionSchema = z
  .object({ id: z.string(), project: z.string(), blockedBy: z.array(z.string()).optional(), after: z.array(z.string()).optional() })
  .passthrough()
  .transform(({ after, blockedBy, ...rest }) => ({ ...rest, blockedBy: blockedBy ?? after ?? [] }) as unknown as ActionTarget)

function readLaunchArgs(args: unknown): LaunchArgs {
  if (typeof args !== 'object' || args === null || !('option' in args)) throw new LaunchFailure('worktree', 'the launch record holds no row to rebuild the launch from')
  const { option, overrides } = args as { option: unknown; overrides?: StartOverrides }
  const parsed = storedOptionSchema.safeParse(option)
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => `${i.path.join('.') || 'option'}: ${i.message}`).join('; ')
    throw new LaunchFailure('worktree', `the launch record's option does not parse (${fields})`)
  }
  return { option: parsed.data, overrides: overrides ?? {} }
}

const errorText = (error: unknown): string => errorMessage(error)

/** #835: a write that fails leaves the thread with no bridge-sent model on record, so its follow-ups keep its model; the launched thread is not undone for it. */
function recordSentModel(deps: StarterDeps, threadId: string, model: ModelRef): void {
  try {
    launcherFor(deps).setSentModel(threadId, { instanceId: model.instanceId, model: model.model, ...(model.options === undefined ? {} : { options: model.options }) })
  } catch (error) {
    console.warn(`launch ${threadId}: could not record the model sent: ${errorText(error)}`)
  }
}

/**
 * Steps 4 and 5 of the launch sequence (reqts/row-lifecycle.md §5.2): the worktree, the brief, and `orchestration.launchThread`
 * with the record's ids. A failure before the command leaves this machine, or a definite answer from T3, is a `LaunchFailure`;
 * a throw from `launchThread` with no outcome is unknown and records nothing.
 */
function attemptFor(deps: StarterDeps, spec: RunnerSpec): AttemptFn {
  return async (record, launchTiming: AttemptTiming | undefined, sent: () => void, scope?: LaunchScope) => {
    // #517: the longest stretch the event loop ran late during this attempt; a synchronous block delays every awaited step the same way.
    const loop = monitorEventLoopDelay({ resolution: 10 })
    loop.enable()
    try {
      return await attemptWith(deps, spec, record, launchTiming, sent, loop, scope)
    } finally {
      loop.disable()
    }
  }
}

type Timed = <T>(step: StepName, work: () => Promise<T>) => Promise<T>

/** docketship#1931: the step that threw each error, so step 4's catch names it. The innermost step tags first and a tag is never replaced. */
const throwingStep = new WeakMap<object, string>()

function tagStep(error: unknown, step: string): void {
  if (typeof error === 'object' && error !== null && !throwingStep.has(error)) throwingStep.set(error, step)
}

/** Runs `work` and tags an error it throws with `step`, for a step the timer does not measure. */
async function namedStep<T>(step: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    tagStep(error, step)
    throw error
  }
}

/** #517: the stopwatch of one attempt: milliseconds per step, and each git call's name and milliseconds. */
interface AttemptTimer {
  steps: Record<StepName, number>
  gitCalls: { name: string; ms: number }[]
  /** `deps.git` with every call recorded in `gitCalls`, so the worktree step names the call that took the time. */
  git: GitRunner
  timed: Timed
}

function attemptTimer(deps: StarterDeps, launchTiming: AttemptTiming | undefined): AttemptTimer {
  // #517: the milliseconds of each step, so a Start that takes a minute names the step that took it.
  const steps: Record<StepName, number> = { record: launchTiming?.recordMs ?? 0, protocol: 0, shell: 0, policy: 0, worktree: 0, marker: 0, brief: 0, launch: 0, listed: 0 }
  const gitCalls: { name: string; ms: number }[] = []
  const git: GitRunner = {
    ...deps.git,
    run: async (args, cwd, options) => {
      const at = ports().clock.now()
      try {
        return await deps.git.run(args, cwd, options)
      } finally {
        gitCalls.push({ name: args.slice(0, args[0] === 'worktree' ? 2 : 1).join('-'), ms: ports().clock.now() - at })
      }
    },
  }
  const timed: Timed = async (step, work) => {
    const at = ports().clock.now()
    try {
      return await work()
    } catch (error) {
      tagStep(error, step)
      throw error
    } finally {
      steps[step] += ports().clock.now() - at
    }
  }
  return { steps, gitCalls, git, timed }
}

/** What every step of one attempt reads: the launch's row, its overrides, and the T3 it runs on. */
interface AttemptContext {
  deps: StarterDeps
  spec: RunnerSpec
  option: ActionTarget
  overrides: StartOverrides
  root: string
  timer: AttemptTimer
  /** #1424: the shell read this launch shares; absent when a recovery repeats the attempt on its own. */
  scope: LaunchScope | undefined
}

/** What step 4 hands to step 5: where the thread runs, the brief, and the model it was resolved to. */
interface Prepared {
  placement: Pick<LaunchThreadInput, 'worktreePath' | 'branch' | 'newWorktree'>
  projectId: string
  text: string
  settings: ThreadSettings
  model: NonNullable<ThreadResult['model']>
  /** docketship#1004: the repo-policy or config model, before Auto replaces it; a launch T3 refuses for a disabled instance tries it after the same model elsewhere. */
  defaultSelection: SelectedModel
}

/** The T3 project whose workspace root is the repo's checkout; a bridge clone with no project is registered, any other missing project fails the attempt. */
async function projectFor(ctx: AttemptContext, shell: T3Shell): Promise<ShellProject> {
  const { deps, root, timer } = ctx
  const project = shell.projects.find((p) => normalizeProject(p.workspaceRoot) === root)
  if (project !== undefined) return project
  if (!isBridgeClone(deps.config, root)) throw noProject(`no T3 project has workspaceRoot ${root}`)
  return timer.timed('shell', () => registerClone(deps, root))
}

/** #96: the thread's settings and the model report. Override > repo policy > config default; an Auto pick replaces the default when the catalog lists it. */
async function pickModel(ctx: AttemptContext, policyRead: Promise<ModelPolicyResult> | undefined): Promise<Pick<Prepared, 'settings' | 'model' | 'defaultSelection'>> {
  const { deps, spec, option, overrides, root } = ctx
  const base = settingsFor(deps.config, root)
  // #145: every runner consults the policy; `routed` only gates the model report. docketship#2292: the rule is src/launch/model-pick.ts, which the hub's launch verbs share.
  const picked = await pickLaunchModel({
    base: base.modelSelection,
    overrides,
    policyRead,
    modelSelect: deps.modelSelect,
    providers: () => resolveProviders(deps.config),
    option,
    branchPrefix: spec.branchPrefix,
    reportsMiss: spec.routed === true,
    warn: (line) => console.warn(line),
    info: (line) => console.info(line),
  })
  const { modelSelection } = picked
  const { source, policyMiss, autoSelection, defaultSelection } = picked
  const settings: ThreadSettings = { ...base, modelSelection, runtimeMode: overrides.runtimeMode ?? base.runtimeMode }
  const model = { instanceId: modelSelection.instanceId, model: modelSelection.model, source, ...(policyMiss === undefined ? {} : { policyMiss }), ...(source === 'auto' && autoSelection !== undefined ? { tier: autoSelection.tier, lane: autoSelection.lane } : {}) }
  return { settings, model, defaultSelection }
}

/** Where the thread runs: the launch prepares a worktree with git and writes the thread marker in it. */
async function placeWorktree(ctx: AttemptContext, shell: T3Shell, projectId: string, settings: ThreadSettings): Promise<Prepared['placement']> {
  const { deps, spec, option, root, timer } = ctx
  const target = spec.targetFor?.(option)
  const worktree = await timer.timed('worktree', () => prepareWorktree(timer.git, root, option, settings.baseBranch, spec.branchPrefix, target, { liveThreadAt: (dir) => liveThreadBoundTo(shell, projectId, dir), quarantine: { stateDir: deps.config.stateDir, now: deps.now }, platform: process.platform }))
  // BRIEF-8 (#110): the Start runner's branch prefix is `story`; every other runner's prefix names its action.
  await timer.timed('marker', () => writeThreadMarker(timer.git, worktree.dir, { id: option.id, action: spec.branchPrefix === 'story' ? 'start' : spec.branchPrefix, writtenAt: deps.now() }))
  return { worktreePath: worktree.dir, branch: worktree.branch }
}

async function renderBrief(ctx: AttemptContext, overrides: StartOverrides): Promise<string> {
  return ctx.spec.messageFor(ctx.option, ctx.deps.threads?.history(ctx.option), overrides)
}

/** Step 4: the T3 reads, the model, the worktree and the brief. A failure here is a `LaunchFailure` before anything leaves this machine. */
async function prepareAttempt(ctx: AttemptContext): Promise<Prepared> {
  const { deps, overrides, root, timer, scope } = ctx
  try {
    // #517: the model policy (a registry file) and the brief (template reads from GitHub) need nothing from T3 or git, so they run beside the T3 reads.
    // The catch keeps a read that fails before its turn to be awaited from raising an unhandled rejection.
    const alongside = <T>(read: Promise<T>): Promise<T> => {
      read.catch(() => undefined)
      return read
    }
    const modelPolicy = deps.modelPolicy
    const policyRead = overrides.modelSelection === undefined && modelPolicy !== undefined ? alongside(timer.timed('policy', () => modelPolicy(root))) : undefined
    const briefRead = alongside(timer.timed('brief', () => renderBrief(ctx, overrides)))
    await timer.timed('protocol', () => deps.t3.assertProtocol())
    const shell = await timer.timed('shell', () => launchShellRead(deps.t3, scope))
    const projectId = (await namedStep('project', () => projectFor(ctx, shell))).id
    const { settings, model, defaultSelection } = await namedStep('model', () => pickModel(ctx, policyRead))
    const placement = await placeWorktree(ctx, shell, projectId, settings)
    // docketship#1076: the brief above rendered for Claude while the model was still unresolved; a provider with fewer capabilities gets it again from its own profile.
    const profile = profileFor(settings.modelSelection)
    const text = profile === FULL_PROFILE ? await briefRead : await renderBrief(ctx, { ...overrides, profile })
    return { placement, projectId, text, settings, model, defaultSelection }
  } catch (error) {
    if (error instanceof LaunchFailure) throw error
    if (error instanceof T3Error) throw new LaunchFailure('t3-unreachable', errorText(error), { cause: error })
    const step = (typeof error === 'object' && error !== null ? throwingStep.get(error) : undefined) ?? 'prepare'
    // #1931: a failed git call in the worktree or marker step stays `worktree`; any other exception (a TypeError in the brief, say) is a bug in the bridge and keeps its stack.
    if ((step === 'worktree' || step === 'marker') && !isProgrammingError(error)) throw new LaunchFailure('worktree', errorText(error), { cause: error })
    throw new LaunchFailure('internal', internalFailureText(step, error), { cause: error })
  }
}

/** Step 5: `orchestration.launchThread` with the record's ids, retried on another provider instance when T3 reports the chosen one disabled. */
async function launchThread(ctx: AttemptContext, record: LaunchRecord, prepared: Prepared, sent: () => void): Promise<{ model: Prepared['model']; resumed: boolean; launchMs: number }> {
  const { deps, spec, option, overrides, root } = ctx
  const { placement, projectId, text, defaultSelection } = prepared
  let { settings, model } = prepared
  const launching = ports().clock.now()
  let resumed = false
  try {
    // INBOX-11: the record lands before the launch, so a thread that settles at once is still found.
    recordSubject(deps, record.threadId, option)
    // #554: the row reads step 5 from here; the write waits for the repo lock like every other launch write.
    await launcherFor(deps).setStep(root, record.threadId, 'thread')
    // #530: the listed deadline counts from here, not from the ledger insert that step 4 may outlast.
    sent()
    const commandId = record.commandId ?? deps.newId()
    // docketship#1076: the brief renders from the capabilities of the model it is sent to; a fallback onto another profile re-renders it.
    const launch = async (modelSelection: SelectedModel) =>
      deps.t3.launchThread({
        commandId,
        threadId: record.threadId,
        projectId,
        title: threadTitleFor(spec.branchPrefix, option.title),
        // docketship#734, #804: an autostarted or Auto-clicked thread's model comes from the selector (already in `settings`); otherwise the configured model, with no options key.
        modelSelection,
        runtimeMode: settings.runtimeMode,
        interactionMode: settings.interactionMode,
        ...placement,
        messageId: deps.newId(),
        text: profileFor(modelSelection) === profileFor(settings.modelSelection) ? text : await renderBrief(ctx, { ...overrides, profile: profileFor(modelSelection) }),
      } as LaunchThreadInput)
    // docketship#1004: T3 resolves a provider instance's enabled state per project, so a launch can be refused after the pick validated. It then runs on
    // another instance: the same model first, then the default model, then any enabled instance (the active claude-swap account's instance may be the disabled one).
    const { result, used, rejected } = await retryOnDisabledInstance<LaunchThreadResult, SelectedModel>(
      (modelSelection) => launch(modelSelection ?? settings.modelSelection),
      undefined,
      (refused) => {
        const alternatives = fallbackSelections({ providers: resolveProviders(deps.config), selection: settings.modelSelection, rejected: refused, defaults: defaultSelection })
        if (alternatives.length === 0) console.warn(`${spec.branchPrefix} ${option.id}: T3 reports provider instance ${JSON.stringify(refused)} disabled for project ${projectId}, and no other enabled instance is available`)
        return alternatives
      },
    )
    const launchedOn = used ?? settings.modelSelection
    if (rejected !== null) console.warn(`${spec.branchPrefix} ${option.id}: T3 reports provider instance ${JSON.stringify(rejected)} disabled for project ${projectId}; launched on ${JSON.stringify(launchedOn.instanceId)} instead`)
    settings = { ...settings, modelSelection: launchedOn }
    model = { ...model, instanceId: launchedOn.instanceId, model: launchedOn.model }
    resumed = result.existing === true
    // #835: a resumed command reused a thread that already ran, so the model sent now may not be the one it runs.
    if (!resumed) recordSentModel(deps, record.threadId, settings.modelSelection)
  } catch (error) {
    if (error instanceof T3Error && error.outcome === 'rejected') {
      // #1045: a rejection that names a disabled provider instance is config-blocked, not a plain rejection: the row waits and the sweep retries it.
      const blocked = configBlockOf(errorText(error))
      throw new LaunchFailure(blocked === null ? 't3-rejected' : 'config-blocked', errorText(error), { cause: error })
    }
    if (error instanceof T3Error && error.outcome === 'unreachable') throw new LaunchFailure('t3-unreachable', errorText(error), { cause: error })
    throw error
  }
  return { model, resumed, launchMs: ports().clock.now() - launching }
}

/** #636: the Start response does not wait for the listing reads; the line prints when they finish, and a failed read prints `listed_ms=never`. */
function reportTiming(ctx: AttemptContext, record: LaunchRecord, loop: ReturnType<typeof monitorEventLoopDelay>, stepFourMs: number, launchMs: number): void {
  const { deps, timer } = ctx
  const { steps, gitCalls } = timer
  steps.launch = launchMs
  const loopLagMs = Math.round(loop.max / 1e6)
  void timeListing(deps, deps.t3, record.threadId)
    .catch(() => null)
    .then((listedMs) => {
      steps.listed = listedMs ?? 0
      const slowest = STEP_NAMES.reduce((a, b) => (steps[b] > steps[a] ? b : a))
      const split = STEP_NAMES.filter((step) => step !== 'launch' && step !== 'listed').map((step) => `${step}_ms=${steps[step]}`).join(' ')
      ;(deps.timing ?? ((line: string) => console.info(line)))(
        `launch-timing thread=${record.threadId} kind=${record.kind} attempt=${record.attempts} step4_ms=${stepFourMs} launch_ms=${launchMs} listed_ms=${listedMs ?? 'never'} ${split} loop_lag_ms=${loopLagMs} git=${gitCalls.map((call) => `${call.name}:${call.ms}`).join(',') || 'none'} slowest=${slowest}`,
      )
    })
}

async function attemptWith(deps: StarterDeps, spec: RunnerSpec, record: LaunchRecord, launchTiming: AttemptTiming | undefined, sent: () => void, loop: ReturnType<typeof monitorEventLoopDelay>, scope: LaunchScope | undefined) {
  const { option, overrides } = readLaunchArgs(record.args)
  const root = normalizeProject(option.project)
  const began = ports().clock.now()
  const timer = attemptTimer(deps, launchTiming)
  // #554: recovery repeats steps 4 and 5 for a record a crash left on `thread`; the row reads the worktree step again until step 5 is reached.
  if (record.step !== 'worktree') await launcherFor(deps).setStep(root, record.threadId, 'worktree')
  // A local Start needs a checkout path. A repo slug here means the registry named no project for the repo (action-target.ts falls back to `row.repo`), so the T3 project search for it never runs.
  if (!isAbsolute(root)) throw noProject(`the registry has no checkout for ${root}: its project lookup came back empty, so the option carried the repo name where a path belongs`)
  const ctx: AttemptContext = { deps, spec, option, overrides, root, timer, scope }
  const prepared = await prepareAttempt(ctx)
  const stepFourMs = ports().clock.now() - began
  const { model, resumed, launchMs } = await launchThread(ctx, record, prepared, sent)
  reportTiming(ctx, record, loop, stepFourMs, launchMs)
  // A resumed command already had its thread; only a fresh one starts the goal watch.
  if (!resumed) spec.onLaunched?.(option, record.threadId)
  return { model, resumed }
}

export function createThreadRunner(deps: StarterDeps, spec: RunnerSpec) {
  const { kind, branchPrefix, routed = false, targetFor, fresh = false } = spec
  const launcher = launcherFor(deps)
  launcher.register(kind, attemptFor(deps, spec))
  return async (option: ActionTarget, overrides: StartOverrides = {}): Promise<ThreadResult> => {
    const root = normalizeProject(option.project)
    // SPEND-8: only the Start path routes; answer and review threads never pass `routed`.
    let route: RunnerRoute | undefined
    if (routed) {
      route = deps.route === undefined ? { runner: 'local', reason: 'no router configured' } : await deps.route(root)
    }
    const stamp = (result: ThreadResult, reason = route?.reason): ThreadResult =>
      route === undefined || reason === undefined ? result : { ...result, runner: 'local', reason }
    const target = targetFor?.(option)
    const dir = target === undefined ? worktreeDir(root, option) : targetDir(root, target)
    // BRIEF-8 (#110): the Start runner's branch prefix is `story`; every other runner's prefix names its action.
    const mark = (worktree: string) => writeThreadMarker(deps.git, worktree, { id: option.id, action: branchPrefix === 'story' ? 'start' : branchPrefix, writtenAt: deps.now() })

    const plan: LaunchPlan = { kind, subjectKey: subjectKey(option), root, dir, branch: target?.branch ?? worktreeNames(option, branchPrefix).branch, args: { option, overrides } satisfies LaunchArgs, ...(fresh ? { fresh: true } : {}) }
    const outcome = await launcher.launch(plan, {})
    if (outcome.existing) {
      if (existsSync(dir)) await mark(dir)
      return stamp({ threadId: outcome.threadId, existing: true })
    }
    const { model, resumed } = outcome.result as { model: NonNullable<ThreadResult['model']>; resumed: boolean }
    if (resumed) return stamp({ threadId: outcome.threadId, existing: true })
    // Only a Start reports its model back to the page.
    return stamp(routed ? { threadId: outcome.threadId, model } : { threadId: outcome.threadId })
  }
}
