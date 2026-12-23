import type { HubToAgentMessage, AgentLinkThread, JourneyReport, ReplyResultSchema } from '@docketship/contracts'
import type { z } from 'zod'
import { withUnarchive } from '../../../src/t3/unarchive.js'
import { quietEnoughToArchive } from '../../../src/core/quiet-archive.js'
import { isCheckBack } from '../../../src/core/check-back.js'
import type { ThreadFacts } from '../../../src/core/model.js'
import { T3Error } from '../../../src/t3/errors.js'
import { threadUrl } from '../../../src/t3/thread-index.js'
import type { T3Client } from '../../../src/t3/client.js'
import type { GitRunner } from '../../../src/producer/common/git.js'
import { normalizeProject } from '../../../src/config/project-path.js'
import { liveThreadBoundTo } from '../../../src/launch/default-launcher.js'
import { BranchCheckedOutError, findWorktreeForBranch, gitCwdFor, nodeGitRunner, holdsUnregisteredDir, recoverThreadWorktree, restoreWorktree, WorktreeUnrecoverableError, worktreeDir } from '../../../src/launch/worktree.js'
import { basename } from 'node:path'
import type { BatchCheckRun } from '../../../src/launch/batch-check.js'
import { statusDescription, type DoneCheckRun } from '../../../src/done-check/done-check.js'
import type { LooksDoneRun } from '../../../src/done-check/looks-done-run.js'
import { DONE_CHECK_LIMIT_MS } from '../../core/src/run-limit.js'
import { createCheckSlots, DEFAULT_MAX_CONCURRENT_CHECKS, type CheckSlots } from './check-slots.js'
import type { JourneyRunOutcome } from '../../../src/verify/swarm.js'
import type { MachineOps } from './machine-ops.js'
import { CommandError } from './command-error.js'
import { canonicalDir, createLaunchPrep, launchRecord, sameDir, withProjectLock, type LaunchReport } from './launch-prep.js'
import { createThreadContainer, removeThreadContainers, sandboxBriefNote, type DockerRunner } from '../../../src/core/thread-container.js'

type Command = Exclude<HubToAgentMessage, { kind: 'resume' | 'welcome' }>

export { CommandError }

export type T3CommandClient = Pick<T3Client, 'launchThread' | 'deleteThread' | 'settleThread' | 'archiveThread' | 'unarchiveThread' | 'dispatchMessage' | 'interruptRun'> &
  Partial<Pick<T3Client, 'dismissUserInput' | 'shell' | 'createProject' | 'listScheduledTasks' | 'deleteScheduledTask' | 'unwatchPullRequest' | 'messageReceipt' | 'respondRuntimeRequest' | 'threadDetail' | 'cancelQueuedRun'>>

/** docketship#2231: what a `launch` with `worktree.prepare` needs on this machine: git, the repo's checkout (the registry's project dir), the state dir the quarantine goes under, and a clock. */
export interface LaunchWorktrees {
  git: GitRunner
  /** The checkout of an `owner/name` repo on this machine; undefined when the registry names none. */
  checkoutFor(repo: string): string | undefined
  stateDir: string
  now(): string
  /**
   * docketship#2292: where a repo with no checkout is cloned (the bridge's `<stateDir>/clones`, src/clones.ts), and the URL it is cloned from (default: the GitHub HTTPS URL). Absent `clonesDir`,
   * a launch for a repo the registry has no checkout for fails with `invalid`, as before.
   */
  clonesDir?: string
  cloneUrl?: (repo: string) => string
}

/**
 * #2260: what a `check` command needs on this machine. `run` is the bridge's own done-check (`executeDoneCheck` with the real `gh`, `git` and shell): it reads the `cmd:` items from the PR's closing
 * stories and runs only those, after its own refusals (a GitHub write, a recursion into done-check). The command from the hub carries no command string, and `run` takes none.
 */
export interface CheckRuns {
  /** The checkout of an `owner/name` repo on this machine: the registry project named `project` of that repo, or without a name the first registry project of the repo. Undefined when the registry has none. */
  checkoutFor(repo: string, project?: string): string | undefined
  /** docketship#2559: `signal` aborts the run: the command in flight and what it started are killed, and the scratch worktree is removed. */
  run(check: 'done-check' | 'post-merge', input: { repo: string; pr: number; sha: string; repoDir: string }, signal?: AbortSignal): Promise<DoneCheckRun>
  /** docketship#4685: runs the `checks.batch` checks of the candidate `sha` in a scratch worktree of `repoDir` and posts one commit status per check. Absent: a `batch-check` command fails with `invalid`. */
  runBatch?(input: { repo: string; sha: string; repoDir: string }, signal?: AbortSignal): Promise<BatchCheckRun>
  /** docketship#167: dry-runs open story `story` at merge commit `sha` of `pr` in a scratch worktree of `repoDir` and writes nothing to GitHub. Absent: a `looks-done` command fails with `invalid`. */
  looksDone?(input: { repo: string; story: number; pr: number; sha: string; repoDir: string }, signal?: AbortSignal): Promise<LooksDoneRun>
}

/** docketship#2855: the done-check runs in flight on this agent, by `repo#pr@sha`, so a `check-abort` from the hub reaches the run it names. */
type RunningChecks = Map<string, AbortController>
const runningKey = (input: { repo: string; pr: number; sha: string }): string => `${input.repo}#${input.pr}@${input.sha}`

/**
 * docketship#2559: a done-check run that passes `limitMs` is aborted, so its commands exit and its scratch worktree is removed, and the command fails with `internal`.
 * docketship#2855: the hub's limit on the run fires first (the agent's starts when the command arrives), and the hub then sends `check-abort`, which aborts the run through `running` and fails the command the same way.
 * A post-merge run has no limit.
 */
async function runWithinLimit(check: 'done-check' | 'post-merge', checks: CheckRuns, input: { repo: string; pr: number; sha: string; repoDir: string }, limitMs: number, running: RunningChecks, slots: CheckSlots): Promise<DoneCheckRun> {
  if (check === 'post-merge') return checks.run(check, input)
  const controller = new AbortController()
  const key = runningKey(input)
  running.set(key, controller)
  const reason = `the done-check of ${input.repo}#${input.pr} passed its ${Math.round(limitMs / 1000)} s limit and was aborted`
  const timer = setTimeout(() => controller.abort(new Error(reason)), limitMs)
  let release: (() => void) | undefined
  try {
    release = await slots.acquire(controller.signal)
    return await checks.run(check, input, controller.signal)
  } catch (error) {
    if (controller.signal.aborted) throw new CommandError('internal', controller.signal.reason instanceof Error ? controller.signal.reason.message : reason)
    throw error
  } finally {
    clearTimeout(timer)
    release?.()
    if (running.get(key) === controller) running.delete(key)
  }
}

/**
 * docketship#4685: the batch checks of a candidate sha, under the same abort registry as a done-check run. The lane's own `test_timeout` (45 minutes by default) ends the batch and the hub then sends `check-abort`;
 * the agent's limit is the backstop for a hub that never does, so it sits above that default.
 */
const BATCH_CHECK_LIMIT_MS = 50 * 60_000
async function runBatchWithinLimit(run: NonNullable<CheckRuns['runBatch']>, input: { repo: string; pr: number; sha: string; repoDir: string }, running: RunningChecks, slots: CheckSlots): Promise<BatchCheckRun> {
  const controller = new AbortController()
  const key = runningKey(input)
  running.set(key, controller)
  const reason = `the batch checks of ${input.repo}@${input.sha.slice(0, 7)} passed their ${Math.round(BATCH_CHECK_LIMIT_MS / 1000)} s limit and were aborted`
  const timer = setTimeout(() => controller.abort(new Error(reason)), BATCH_CHECK_LIMIT_MS)
  let release: (() => void) | undefined
  try {
    release = await slots.acquire(controller.signal)
    return await run({ repo: input.repo, sha: input.sha, repoDir: input.repoDir }, controller.signal)
  } catch (error) {
    if (controller.signal.aborted) throw new CommandError('internal', controller.signal.reason instanceof Error ? controller.signal.reason.message : reason)
    throw error
  } finally {
    clearTimeout(timer)
    release?.()
    if (running.get(key) === controller) running.delete(key)
  }
}

/**
 * docketship#167: one story's dry run, under the same abort registry and limit as a done-check run. The hub's limit on the run fires first and sends `check-abort`; this limit is the backstop.
 */
async function runLooksDoneWithinLimit(run: NonNullable<CheckRuns['looksDone']>, input: { repo: string; story: number; pr: number; sha: string; repoDir: string }, limitMs: number, running: RunningChecks, slots: CheckSlots): Promise<LooksDoneRun> {
  const controller = new AbortController()
  const key = runningKey(input)
  running.set(key, controller)
  const reason = `the looks-done run of ${input.repo}#${input.story} at ${input.sha.slice(0, 7)} passed its ${Math.round(limitMs / 1000)} s limit and was aborted`
  const timer = setTimeout(() => controller.abort(new Error(reason)), limitMs)
  let release: (() => void) | undefined
  try {
    release = await slots.acquire(controller.signal)
    return await run(input, controller.signal)
  } catch (error) {
    if (controller.signal.aborted) throw new CommandError('internal', controller.signal.reason instanceof Error ? controller.signal.reason.message : reason)
    throw error
  } finally {
    clearTimeout(timer)
    release?.()
    if (running.get(key) === controller) running.delete(key)
  }
}

/** The longest comment body a check reply carries; a longer one is cut by {@link capComment}. */
const CHECK_COMMENT_MAX = 60_000

/**
 * A comment of at most `max` characters: a longer one is cut at a line end, any code fence the cut leaves open is closed, and a last line says how much was dropped.
 * The fences in a done-check comment are indented by two spaces, so a fence line is any line that starts with optional spaces and three backticks.
 */
function capComment(comment: string, max: number): string {
  if (comment.length <= max) return comment
  const note = (kept: number): string => `\n_(comment truncated: ${kept} of ${comment.length} characters shown)_\n`
  const reserve = 200
  let cut = comment.slice(0, max - reserve)
  const lastBreak = cut.lastIndexOf('\n')
  if (lastBreak > 0) cut = cut.slice(0, lastBreak)
  const fences = cut.split('\n').filter((line) => /^\s*```/.test(line))
  const close = fences.length % 2 === 1 ? `\n${/^(\s*)/.exec(fences[fences.length - 1] ?? '')?.[1] ?? ''}\`\`\`` : ''
  return `${cut}${close}\n${note(cut.length)}`
}

/** docketship#4089: the shell the `verify` command runs its repo's command in. */
export interface VerifyRuns {
  /** Runs `cmd` with `cwd` as the working directory, for at most `timeoutMs`, keeping the last 40 lines of output. */
  run(input: { cwd: string; cmd: string; timeoutMs: number }): Promise<{ code: number | null; tail: string; cutLines: number; timedOut: boolean }>
}

export interface T3CommandsOptions {
  client: T3CommandClient
  /** A fresh id for a thread or message the agent creates. */
  newId: () => string
  /** Opens a `t3code://threads/...` link on this machine (`openThreadLink` in `src/t3/open-thread.ts`). */
  openThread: (link: string) => Promise<void>
  /** T3's own environment id for the `open` link; null until known. */
  environmentId: () => string | null
  /** docketship#2148: archive a thread in T3 right after a `settle` command when it holds no open user-input request. Default false. */
  archiveQuiet?: boolean
  /** One line for a failure the command survives, such as an archive that failed after its settle. */
  warn?: (message: string) => void
  /** docketship#2231: set, a `launch` with `worktree.prepare` prepares its worktree here. Absent, such a launch fails with `invalid`. */
  worktrees?: LaunchWorktrees
  /** docketship#4108: the `docker` program behind a thread's container. Set, a `launch` with `sandbox: 'container'` starts the thread's container here and a settle's `stop-wakes` removes it. Absent: such a launch fails with `invalid`, and `stop-wakes` makes no docker call. */
  docker?: DockerRunner
  /** #2260: set, a `check` command runs here. Absent, such a command fails with `invalid` (an agent that predates it does the same). */
  checks?: CheckRuns
  /** docketship#4089: set, a `verify` command runs here and the agent names it in its hello. Absent: such a command fails with `invalid`. */
  verify?: VerifyRuns
  /** docketship#4221: set, a `digest` command runs here and the agent names it in its hello: the digest of a held thread's transcript (`readThreadDigest`). Absent: such a command fails with `invalid`. */
  digest?: (threadId: string) => string
  /** docketship#2559: the most a done-check run may take before the agent aborts it and replies `internal`. Default: `DONE_CHECK_LIMIT_MS`, the limit at which the hub stops waiting. */
  checkLimitMs?: number
  /** docketship#363: the most done-check, batch-check and looks-done runs this agent runs at once. A run over the cap waits for a free slot, and its own limit and a `check-abort` still end it while it waits. Default: `DEFAULT_MAX_CONCURRENT_CHECKS` (2). */
  maxConcurrentChecks?: number
  /** docketship#4012: set, a `journey-run` command runs here and the agent names it in its hello. Absent: such a command fails with `invalid`. `unknown-ref` fails `not-found`; a rejection fails `internal`. */
  journeys?: { run(request: { ref: string; sha: string }): Promise<JourneyRunOutcome> }
  /** #2361: set, a `machine` command runs here. Absent, such a command fails with `invalid` (an agent that predates it does the same). */
  machine?: MachineOps
  /** docketship#2685: the ids of a thread's pending user-input requests (T3's `runtime_request_id`). Set, a `dismiss-question` command runs here and the agent names it in its hello; absent, such a command fails with `invalid`. */
  pendingUserInputIds?: (threadId: string) => readonly string[]
  /** docketship#5398: whether the owner opened or read the thread within `OWNER_QUIET_MS`, read as the command runs (`ownerSawSince`). Absent, a `settle-closed` settle is refused. */
  ownerSawRecently?: (threadId: string) => boolean
  /** #2232: git for `restore`, `retire` and the worktree recovery before `message`. Default `nodeGitRunner()`. */
  git?: GitRunner
}

export interface T3Commands {
  /** #2260: the hub-to-agent command kinds beyond the original set that `run` serves; the agent names them in its hello. Absent or empty: none. */
  kinds?: readonly string[]
  /** Runs one hub command. `known` holds the threads the agent last sent. Throws a `CommandError` on failure; resolves to the new thread id for a launch. */
  run(command: Command, known: ReadonlyMap<string, AgentLinkThread>, machineId?: string, progress?: (step: 'thread') => void): Promise<CommandResult>
}

const DEFAULT_RUNTIME_MODE = 'full-access'

/** What a command resolves to: a launch's new thread id and its launch record (`ReplyResultSchema`). */
export interface CommandResult {
  threadId?: string
  launch?: LaunchReport
  /** #2232: a `retire` reply names the candidate launches no thread or worktree holds. */
  dismiss?: string[]
  /** #2260: a `check` reply names the run's result. */
  check?: CheckReport
  /** #2361: a `machine` reply holds the op's answer body. */
  machine?: Record<string, unknown>
  /** #2255: a `stop-wakes` reply names each check-back deleted, each PR watch stopped and each failure. */
  notes?: string[]
  /** #2255: a `settle` reply says the agent archived the thread after the settle. */
  archived?: boolean
  /** docketship#2315: a `worktree-clear` reply: the probed path holds no directory git does not register. */
  worktreeClear?: boolean
  /** docketship#4089: a `verify` reply: the run's exit code, head sha and output tail. */
  verify?: VerifyReport
  /** docketship#3811: a `worktree-dirty` reply: the worktree that holds the asked branch has uncommitted edits. False when no worktree holds the branch. */
  worktreeDirty?: boolean
  /** docketship#5328: a `worktrees-dirty` reply: the asked branches whose worktree has uncommitted edits. A branch no worktree holds is not listed. */
  dirtyBranches?: string[]
  /** docketship#4012: a `journey-run` reply carries the run. */
  journey?: JourneyReport
  /** #2428: a `receipt` reply names the user message T3 holds for the asked id, or null. */
  receipt?: string | null
  /** docketship#4221: a `digest` reply carries the thread's digest, empty when the thread has nothing to learn from. */
  digest?: string
}
type CheckReport = NonNullable<z.infer<typeof ReplyResultSchema>['check']>
type VerifyReport = NonNullable<z.infer<typeof ReplyResultSchema>['verify']>
/** The slice of an agent thread the archive predicate reads, as `ThreadFacts`. */
const factsOf = (thread: AgentLinkThread): ThreadFacts => ({
  threadId: thread.threadId, createdAt: thread.createdAt, updatedAt: thread.updatedAt === '' ? thread.createdAt : thread.updatedAt, settledAt: thread.settledAt, archivedAt: thread.archivedAt, deletedAt: thread.deletedAt,
  lastVisitedAt: thread.lastVisitedAt ?? null, branch: thread.branch, relationshipToParent: thread.relationshipToParent ?? null, parentThreadId: thread.parentThreadId, pullRequests: thread.pullRequests ?? [],
  runs: thread.runs, messages: thread.messages, openUserInput: thread.openUserInput?.text ?? null, subagents: thread.subagents,
  ...(thread.cancelledUserInput === undefined ? {} : { cancelledUserInput: thread.cancelledUserInput }),
  ...(thread.openTool === undefined ? {} : { openTool: thread.openTool }),
})

/** A wire model selection as T3 takes it: the record of options becomes a list of `{ id, value }`, and a value that is neither a string nor a boolean is dropped. */
const t3ModelSelection = (selection: { instanceId: string; model: string; options?: Record<string, unknown> | undefined }) => ({
  instanceId: selection.instanceId,
  model: selection.model,
  ...(selection.options === undefined ? {} : { options: Object.entries(selection.options).flatMap(([id, value]) => (typeof value === 'string' || typeof value === 'boolean' ? [{ id, value }] : [])) }),
})

export function createT3Commands(options: T3CommandsOptions): T3Commands {
  // docketship#2148: the threads this agent archived. A command to one unarchives it first; a thread the owner archived by hand is never unarchived, and the
  // command to it fails with T3's reason. The set lives in memory, so after an agent restart a thread archived earlier is treated like a hand-archived one.
  const archivedHere = new Set<string>()
  const archiveClient = options.client
  const client = withUnarchive(options.client, { archivedByDocketship: (threadId) => archivedHere.has(threadId), unarchived: (threadId) => void archivedHere.delete(threadId) })
  const requireThread = (id: string, known: ReadonlyMap<string, AgentLinkThread>): AgentLinkThread => {
    const thread = known.get(id)
    if (thread === undefined) throw new CommandError('not-found', `thread ${id} is not held by this agent`)
    return thread
  }

  /** docketship#2231: the launch record this agent holds for a launch it ran, in the bridge ledger's fields. */
  const launchReport = (command: Extract<Command, { kind: 'launch' }>, named: { subjectKey: string; kind: string }, threadId: string, branch: string | null): LaunchReport =>
    launchRecord(command.requestId, named, threadId, branch, options.worktrees?.now() ?? new Date().toISOString())

  /**
   * docketship#2231: the bridge's `placeWorktree` and `projectFor` on this machine. The checkout comes from the registry; the T3 project is the one whose workspaceRoot is that checkout,
   * registered when T3 has none. A worktree a live thread holds is `conflict` (the bridge's WorktreeBusyError, a 409).
   */
  const prepareLaunch = async (
    command: Extract<Command, { kind: 'launch' }>,
    prepare: { repo: string; id: string; title: string; branchPrefix: string; ladderId?: string | undefined; target?: { branch: string; dirName: string; remote?: boolean | undefined; from?: string | undefined } | undefined }
  ): Promise<{ dir: string; branch: string; projectId: string }> => {
    const w = options.worktrees
    if (w === undefined) throw new CommandError('invalid', 'this agent prepares no worktrees (no registry on this machine)')
    const root = await launchPrep.checkoutRoot(prepare.repo)
    if (client.shell === undefined) throw new CommandError('internal', 'the T3 client cannot read projects')
    const shell = client.shell.bind(client)
    // The projects T3 lists now: the checkout's, found by its canonical path. A thread bound to the worktree counts as live when T3 lists it, whatever the agent's own window holds, as the bridge's `liveThreadBoundTo`.
    const first = await shell()
    const found = first.projects.find((p) => sameDir(p.workspaceRoot, root))
    const worktree = await launchPrep.place(command, prepare, root, (dir) => found !== undefined && liveThreadBoundTo(first, found.id, dir))
    // docketship#5321: the first read already listed the checkout's project, so its id is the answer; each shell read took 7 to 10 s on a loaded T3, against a 10 s first wait.
    // The project is registered only once the worktree exists, so a failed prep leaves nothing in T3. Find-or-create runs one at a time per checkout, so two launches for a new repo register one project.
    let projectId: string
    try {
      projectId = found !== undefined ? found.id : await withProjectLock(canonicalDir(root), async () => {
        const project = (await shell()).projects.find((p) => sameDir(p.workspaceRoot, root))
        if (project !== undefined) return project.id
        if (client.createProject === undefined) throw new CommandError('internal', 'the T3 client cannot register a project')
        const created = options.newId()
        try {
          await client.createProject({ commandId: options.newId(), projectId: created, title: basename(root), workspaceRoot: root, createdAt: w.now() })
        } catch (error) {
          throw new CommandError('t3-unreachable', `no T3 project has workspaceRoot ${root}, and registering it failed: ${error instanceof Error ? error.message : String(error)}`)
        }
        return created
      })
    } catch (error) {
      await launchPrep.discard(root, worktree)
      throw error
    }
    await launchPrep.mark(worktree.dir, prepare)
    return { dir: worktree.dir, branch: worktree.branch, projectId }
  }

  const launchPrep = createLaunchPrep(options.worktrees, options.newId)
  const git = (): GitRunner => (options.git ??= nodeGitRunner())
  /** docketship#4220: the container a thread's end (settle, delete, retire, stop-wakes) removes. Notes name what went; none when the agent has no docker runner or the thread has no container, so a second call is a no-op. A failure is a note, never a throw: the end has already gone out. */
  const dropContainers = async (threadId: string): Promise<string[]> => (options.docker === undefined ? [] : removeThreadContainers(options.docker, threadId))
  const runningChecks: RunningChecks = new Map()
  const checkSlots = createCheckSlots(options.maxConcurrentChecks ?? DEFAULT_MAX_CONCURRENT_CHECKS)
  const missingOf = (id: string, known: ReadonlyMap<string, AgentLinkThread>, verb: string) => {
    const thread = requireThread(id, known)
    if (thread.missingWorktree == null) throw new CommandError('conflict', `thread ${id} has no missing worktree to ${verb}`)
    return { thread, gone: thread.missingWorktree }
  }
  /** docketship#3231: T3's own auto-settle skips a pinned or "Do not settle" thread, and its explicit `thread.settle` checks neither flag and clears the pin. Every settle path here shares this guard. */
  const refuseFlagged = (thread: AgentLinkThread, verb: string): void => {
    if (thread.pinnedAt != null) throw new CommandError('conflict', `thread ${thread.threadId} is pinned in T3 (since ${thread.pinnedAt}), so it is not ${verb}`)
    if (thread.autoSettleDisabledAt != null) throw new CommandError('conflict', `thread ${thread.threadId} is marked Do not settle in T3 (since ${thread.autoSettleDisabledAt}), so it is not ${verb}`)
  }
  const guardWorktree = async (work: () => Promise<unknown>): Promise<void> => {
    try {
      await work()
    } catch (error) {
      if (error instanceof WorktreeUnrecoverableError) throw new CommandError('conflict', error.problem)
      if (error instanceof BranchCheckedOutError) throw new CommandError('conflict', error.message)
      throw error
    }
  }

  async function dispatch(command: Command, known: ReadonlyMap<string, AgentLinkThread>, machineId?: string, progress?: (step: 'thread') => void): Promise<CommandResult> {
    switch (command.kind) {
      case 'launch': {
        if (command.modelSelection === undefined) throw new CommandError('invalid', 'launch needs a modelSelection')
        const modelSelection = t3ModelSelection(command.modelSelection)
        const threadId = command.threadId ?? options.newId()
        const w = command.worktree
        const prepare = w.strategy === 'new' ? w.prepare : undefined
        const prepared = prepare === undefined ? undefined : await prepareLaunch(command, prepare)
        const projectId = prepared?.projectId ?? command.projectId
        if (projectId === undefined) throw new CommandError('invalid', 'launch needs a projectId or a worktree.prepare')
        // docketship#4108: the repo's `sandbox: container` gives the thread one container mounted on its worktree; the brief ends with the line that names it. A retried launch finds the container by its label.
        let brief = command.brief
        if (command.sandbox === 'container') {
          if (options.docker === undefined) throw new CommandError('invalid', 'this agent has no docker runner for sandbox: container')
          if (prepared === undefined) throw new CommandError('invalid', 'sandbox: container needs worktree.prepare, so the agent knows the worktree to mount')
          const container = await createThreadContainer(options.docker, { threadId, worktreeDir: prepared.dir })
          brief = `${brief}\n\n${sandboxBriefNote(container.id, prepared.dir, container.ports)}`
        }
        const base = {
          commandId: command.requestId,
          threadId,
          projectId,
          title: command.title,
          modelSelection,
          runtimeMode: command.runtimeMode ?? DEFAULT_RUNTIME_MODE,
          interactionMode: command.interactionMode ?? 'default',
          messageId: options.newId(),
          text: brief,
        }
        const launched = async (input: Parameters<typeof client.launchThread>[0], branch: string | null): Promise<CommandResult> => {
          // docketship#2292: the worktree is ready; the hub's row moves from its worktree step to its thread step.
          progress?.('thread')
          const result = await client.launchThread(input)
          return { threadId: result.threadId, ...(command.launch === undefined ? {} : { launch: launchReport(command, command.launch, result.threadId, branch) }) }
        }
        if (prepared !== undefined) return launched({ ...base, worktreePath: prepared.dir, branch: prepared.branch }, prepared.branch)
        if (w.strategy === 'none') return launched(base, null)
        if (w.strategy === 'new') {
          if (w.baseBranch === undefined || w.branch === undefined) throw new CommandError('invalid', 'a new worktree needs baseBranch and branch')
          return launched({ ...base, newWorktree: { baseRef: w.baseBranch, branch: w.branch, startFromOrigin: true } }, w.branch)
        }
        const holder = [...known.values()].find((t) => t.worktreePath === w.path)
        if (holder?.branch === null || holder === undefined) throw new CommandError('invalid', `no known branch for worktree ${w.path}`)
        return launched({ ...base, worktreePath: w.path, branch: holder.branch }, holder.branch)
      }
      case 'answer': {
        const thread = requireThread(command.threadId, known)
        // docketship#2685: a message to a thread with an open question queues behind it. Respond to the question when T3 lists one; otherwise send the text as a message.
        if (thread.openUserInput !== null && client.respondRuntimeRequest !== undefined && client.threadDetail !== undefined) {
          const detail = await client.threadDetail(command.threadId)
          const open = new Set(detail.runtimeRequests.filter((request) => request.status === 'pending').map((request) => request.id))
          const requests = detail.turnItems.flatMap((item) => {
            const requestId = item.type === 'user_input_request' && typeof item.requestId === 'string' ? item.requestId : undefined
            if (requestId === undefined || !open.has(requestId)) return []
            const ids = (Array.isArray(item.questions) ? item.questions : []).flatMap((q: unknown) => (typeof q === 'object' && q !== null && 'id' in q && typeof q.id === 'string' ? [q.id] : []))
            return ids.length === 0 ? [] : [{ requestId, ids }]
          })
          if (requests.length > 0) {
            for (const [i, { requestId, ids }] of requests.entries()) {
              await client.respondRuntimeRequest({ commandId: i === 0 ? command.requestId : `${command.requestId}:${requestId}`, threadId: command.threadId, requestId, answers: Object.fromEntries(ids.map((id) => [id, command.text])) })
            }
            return {}
          }
        }
        await client.dispatchMessage({ commandId: command.requestId, threadId: command.threadId, messageId: options.newId(), text: command.text })
        return {}
      }
      case 'message': {
        const thread = requireThread(command.threadId, known)
        // #2232: a thread whose worktree folder is gone gets it back first, as the bridge's `recoverWorktreeFor`; a branch that is gone or held elsewhere fails the message.
        await guardWorktree(() => recoverThreadWorktree(git(), { branch: thread.branch, missingWorktree: thread.missingWorktree ?? null }))
        await client.dispatchMessage({ commandId: command.commandId ?? command.requestId, threadId: command.threadId, messageId: command.messageId ?? options.newId(), text: command.text, ...(command.modelSelection === undefined ? {} : { modelSelection: t3ModelSelection(command.modelSelection) }) })
        return {}
      }
      case 'settle': {
        const thread = requireThread(command.threadId, known)
        refuseFlagged(thread, 'settled')
        // docketship#5398: the held snapshot may predate an open by minutes, so the sweep's settle reads it again here.
        if (command.rule === 'settle-closed' && options.ownerSawRecently?.(command.threadId) !== false) throw new CommandError('conflict', `thread ${command.threadId} was opened in T3 within the last day, or its open time cannot be read, so it is not settled`)
        try {
          await client.settleThread({ commandId: command.requestId, threadId: command.threadId })
        } catch (error) {
          // T3 refuses a settle while a queued message exists; replies sent behind an open question sit there and never run. Cancel them and retry once.
          const queued = thread.runs.flatMap((r) => (r.status === 'queued' && r.runId !== null && r.runId !== undefined ? [r.runId] : []))
          // docketship#5286: the closed-subject sweep never cancels a queued reply to force its settle; the refusal goes back to the hub and the thread stays.
          if (command.rule === 'settle-closed' || !(error instanceof Error) || !error.message.includes('has a queued message') || client.cancelQueuedRun === undefined || queued.length === 0) throw error
          for (const runId of queued) await client.cancelQueuedRun({ commandId: `${command.requestId}:cancel:${runId}`, threadId: command.threadId, runId })
          options.warn?.(`cancelled ${queued.length} queued message(s) on ${command.threadId} so its settle can pass`)
          await client.settleThread({ commandId: `${command.requestId}:retry`, threadId: command.threadId })
        }
        // docketship#4220: the settle (a hub rule's or one pressed by hand) ends the thread, so its container goes with it.
        const containerNotes = await dropContainers(command.threadId)
        const notes = containerNotes.length === 0 ? {} : { notes: containerNotes }
        // docketship#2148: T3 cannot move a thread between projects, so a thread that asked for input stays listed.
        // The settle is done at this point, so a failed archive warns and the command still succeeds.
        // #2255: the hub names the rule that settled the thread; a settle with none is the row button's (`settle-row`).
        if (options.archiveQuiet === true && archiveClient.archiveThread !== undefined && quietEnoughToArchive({ rule: command.rule ?? 'settle-row', thread: factsOf(thread), parked: command.parked ?? null, launchedByDocketship: command.launched ?? null })) {
          try {
            await archiveClient.archiveThread({ commandId: `${command.requestId}:archive`, threadId: command.threadId })
            archivedHere.add(command.threadId)
            return { archived: true, ...notes }
          } catch (error) {
            options.warn?.(`archive failed for ${command.threadId} after its settle: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        return notes
      }
      case 'delete': {
        requireThread(command.threadId, known)
        await client.deleteThread({ commandId: command.requestId, threadId: command.threadId })
        // docketship#4220: T3 deleted the thread, so its container goes with it.
        const containerNotes = await dropContainers(command.threadId)
        return containerNotes.length === 0 ? {} : { notes: containerNotes }
      }
      case 'interrupt': {
        const thread = requireThread(command.threadId, known)
        const active = [...thread.runs].reverse().find((r) => r.runId !== null && (r.status === 'running' || r.status === 'starting' || r.status === 'queued'))
        if (active?.runId === undefined || active.runId === null) throw new CommandError('conflict', `thread ${command.threadId} has no active run`)
        if (client.interruptRun === undefined) throw new CommandError('internal', 'the T3 client cannot interrupt a run')
        await client.interruptRun({ commandId: command.requestId, threadId: command.threadId, runId: active.runId })
        return {}
      }
      // docketship#2685: a thread's open question holds every later message in a queue that never starts, so the hub dismisses it before it settles the thread of a story that closed.
      case 'dismiss-question': {
        requireThread(command.threadId, known)
        if (options.pendingUserInputIds === undefined) throw new CommandError('invalid', 'this agent cannot read pending requests')
        if (client.dismissUserInput === undefined) throw new CommandError('internal', 'the T3 client cannot dismiss a question')
        const ids = options.pendingUserInputIds(command.threadId)
        if (ids.length === 0) return { notes: ['no pending question'] }
        const notes: string[] = []
        for (const id of ids) {
          await client.dismissUserInput({ commandId: `${command.requestId}:${id}`, threadId: command.threadId, requestId: id })
          notes.push(`dismissed question ${id}`)
        }
        return { notes }
      }
      // #2255: the settle-time cleanup.
      case 'stop-wakes': {
        const thread = requireThread(command.threadId, known)
        const notes: string[] = []
        const text = (error: unknown): string => (error instanceof Error ? error.message : String(error))
        // docketship#4458: a stop that names a PR leaves the thread unsettled, so it deletes no task; a settle's stop deletes only the thread's check-backs, never a webhook task or a task the owner made.
        if (command.pr === undefined && client.listScheduledTasks !== undefined && client.deleteScheduledTask !== undefined) {
          try {
            for (const task of (await client.listScheduledTasks()).filter((t) => t.threadId === command.threadId && isCheckBack(t))) {
              try {
                await client.deleteScheduledTask({ id: task.id })
                notes.push(`deleted check-back "${task.title}" (${task.id})`)
              } catch (error) {
                options.warn?.(`check-back delete failed for ${command.threadId} (${task.id}): ${text(error)}`)
                notes.push(`check-back delete failed for "${task.title}" (${task.id}): ${text(error)}`)
              }
            }
          } catch (error) {
            options.warn?.(`check-back list failed for ${command.threadId}: ${text(error)}`)
            notes.push(`check-back list failed: ${text(error)}`)
          }
        }
        if (client.unwatchPullRequest !== undefined) {
          // A `branch` link is T3's guess from the branch name; the thread never linked or watched it.
          const only = command.pr
          const links = (thread.pullRequests ?? []).filter((l) => l.source !== 'branch').filter((l) => only === undefined || (l.repo.toLowerCase() === only.repo.toLowerCase() && l.number === only.number))
          for (const link of links) {
            try {
              await client.unwatchPullRequest({ commandId: `${command.requestId}:${link.repo}#${link.number}`, threadId: command.threadId, repository: link.repo, number: link.number })
              notes.push(`stopped PR watch on ${link.repo}#${link.number}`)
            } catch (error) {
              options.warn?.(`PR watch stop failed for ${command.threadId} (${link.repo}#${link.number}): ${text(error)}`)
              notes.push(`PR watch stop failed on ${link.repo}#${link.number}: ${text(error)}`)
            }
          }
        }
        // docketship#4108: a stop that names a PR ended a wait before the story settled, so the thread keeps its container; a settle's stop removes it.
        if (command.pr === undefined) notes.push(...(await dropContainers(command.threadId)))
        return { notes }
      }
      // #2428: the receipt read the hub's message class gates a wake on, as the bridge's `wakeReceipt`.
      case 'receipt': {
        requireThread(command.threadId, known)
        if (client.messageReceipt === undefined) throw new CommandError('invalid', 'the T3 client cannot read message receipts')
        return { receipt: await client.messageReceipt(command.threadId, command.messageId) }
      }
      // docketship#4221: the transcript digest the hub's curator reads. The transcript stays on this machine; only the digest string crosses the link.
      case 'digest': {
        requireThread(command.threadId, known)
        if (options.digest === undefined) throw new CommandError('invalid', 'this agent builds no thread digest')
        return { digest: options.digest(command.threadId) }
      }
      // #2232: the local-worktree commands.
      case 'restore': {
        const { thread, gone } = missingOf(command.threadId, known, 'restore')
        const branch = thread.branch
        if (branch === null || branch === '') throw new CommandError('conflict', 'the thread names no branch to restore')
        await guardWorktree(() => restoreWorktree(git(), gone.path, branch, gone.repoDir))
        return {}
      }
      case 'retire': {
        const { thread: retired, gone } = missingOf(command.threadId, known, 'retire')
        refuseFlagged(retired, 'retired')
        await client.settleThread({ commandId: command.requestId, threadId: command.threadId })
        // docketship#4220: a retired thread's worktree is gone and the thread is settled, so its container goes too.
        const containerNotes = await dropContainers(command.threadId)
        // When git cannot answer, no candidate is provably worktree-less and none is named.
        const porcelain = await git().run(['worktree', 'list', '--porcelain'], gitCwdFor(gone.path, gone.repoDir)).then((r) => r.stdout, () => null)
        const orphan = (c: { threadId: string; branch: string | null; machineId?: string | undefined }): boolean =>
          (c.machineId === undefined || c.machineId === machineId) && c.threadId !== command.threadId && porcelain !== null && !known.has(c.threadId) && (c.branch === null || findWorktreeForBranch(porcelain, c.branch) === null)
        return { dismiss: (command.candidates ?? []).filter(orphan).map((c) => c.threadId), ...(containerNotes.length === 0 ? {} : { notes: containerNotes }) }
      }
      // docketship#2315: the path a launch of this option would use, read the way the bridge's `worktreeClearIds` reads it. Nothing on disk changes.
      case 'worktree-clear': {
        const w = options.worktrees
        if (w === undefined) throw new CommandError('invalid', 'this agent prepares no worktrees (no registry on this machine)')
        const raw = w.checkoutFor(command.repo)
        if (raw === undefined) throw new CommandError('not-found', `this machine has no checkout of ${command.repo}`)
        const root = normalizeProject(raw)
        const dir = worktreeDir(root, { id: command.id, title: command.title, ...(command.ladderId === undefined ? {} : { ladderId: command.ladderId }) })
        // When git cannot answer, the path is not provably clear.
        const listing = await w.git.run(['worktree', 'list', '--porcelain'], root).then((r) => r.stdout, () => null)
        return { worktreeClear: listing !== null && !holdsUnregisteredDir(dir, listing) }
      }
      // docketship#3811: the worktree that holds the branch, found the way `prepareWorktree` finds a Fix target's. Nothing on disk changes. A git failure throws, so the hub reads no answer.
      case 'worktree-dirty': {
        const w = options.worktrees
        if (w === undefined) throw new CommandError('invalid', 'this agent prepares no worktrees (no registry on this machine)')
        const raw = w.checkoutFor(command.repo)
        if (raw === undefined) throw new CommandError('not-found', `this machine has no checkout of ${command.repo}`)
        const root = normalizeProject(raw)
        const held = findWorktreeForBranch((await w.git.run(['worktree', 'list', '--porcelain'], root)).stdout, command.branch)
        if (held === null) return { worktreeDirty: false }
        return { worktreeDirty: (await w.git.run(['status', '--porcelain'], held)).stdout.trim() !== '' }
      }
      // docketship#5328: `worktree-dirty` for many branches of one repo: one `git worktree list`, then one `git status` per held worktree, four at a time. A git failure throws, so the hub reads no answer.
      case 'worktrees-dirty': {
        const w = options.worktrees
        if (w === undefined) throw new CommandError('invalid', 'this agent prepares no worktrees (no registry on this machine)')
        const raw = w.checkoutFor(command.repo)
        if (raw === undefined) throw new CommandError('not-found', `this machine has no checkout of ${command.repo}`)
        const root = normalizeProject(raw)
        const listing = (await w.git.run(['worktree', 'list', '--porcelain'], root)).stdout
        const held = command.branches.flatMap((branch) => {
          const dir = findWorktreeForBranch(listing, branch)
          return dir === null ? [] : [{ branch, dir }]
        })
        const dirtyBranches: string[] = []
        for (let from = 0; from < held.length; from += 4) {
          const answers = await Promise.all(held.slice(from, from + 4).map(async ({ branch, dir }) => ((await w.git.run(['status', '--porcelain'], dir)).stdout.trim() !== '' ? branch : null)))
          for (const branch of answers) if (branch !== null) dirtyBranches.push(branch)
        }
        return { dirtyBranches }
      }
      // docketship#4012: one journey at one sha on this machine's own docketship checkout (`docketship swarm`).
      case 'journey-run': {
        const journeys = options.journeys
        if (journeys === undefined) throw new CommandError('invalid', 'this agent runs no journey')
        const outcome = await journeys.run({ ref: command.ref, sha: command.sha })
        if (outcome.kind === 'unknown-ref') throw new CommandError('not-found', outcome.detail)
        const { kind: _kind, ...journey } = outcome
        return { journey }
      }
      // docketship#4089: the repo's verify command, run in the worktree that holds the thread's branch. The worktree is found as the `worktree-dirty` probe finds it; a branch no worktree holds fails `not-found`, so the hub records no run.
      case 'verify': {
        const w = options.worktrees
        const runner = options.verify
        if (w === undefined || runner === undefined) throw new CommandError('invalid', 'this agent runs no verify command')
        const raw = w.checkoutFor(command.repo)
        if (raw === undefined) throw new CommandError('not-found', `this machine has no checkout of ${command.repo}`)
        const root = normalizeProject(raw)
        const held = findWorktreeForBranch((await w.git.run(['worktree', 'list', '--porcelain'], root)).stdout, command.branch)
        if (held === null) throw new CommandError('not-found', `no worktree on this machine holds ${command.branch}`)
        const sha = (await w.git.run(['rev-parse', 'HEAD'], held)).stdout.trim()
        // A claim at the head the first attempt failed at changed nothing, so the command is not run again.
        if (command.previousSha !== undefined && command.previousSha === sha) return { verify: { sha, code: null, timedOut: false, tail: '', cutLines: 0, sameHead: true } }
        const run = await runner.run({ cwd: held, cmd: command.cmd, timeoutMs: command.timeoutMs })
        return { verify: { sha, code: run.code, timedOut: run.timedOut, tail: run.tail, cutLines: run.cutLines } }
      }
      // #2260: done-check and post-merge run where the checkout is.
      case 'check': {
        const checks = options.checks
        if (checks === undefined) throw new CommandError('invalid', 'this agent runs no check command')
        const repoDir = checks.checkoutFor(command.repo, command.project)
        if (repoDir === undefined) throw new CommandError('not-found', `this machine has no checkout of ${command.repo}`)
        if (command.check === 'batch-check') {
          if (checks.runBatch === undefined) throw new CommandError('invalid', 'this agent runs no batch check')
          const batch = await runBatchWithinLimit(checks.runBatch.bind(checks), { repo: command.repo, pr: command.pr, sha: command.sha, repoDir }, runningChecks, checkSlots)
          return { check: { passed: batch.passed, code: batch.passed ? 0 : 1, sha: batch.sha, description: batch.description, comment: null, closingIssueNumbers: [] } }
        }
        if (command.check === 'looks-done') {
          if (checks.looksDone === undefined) throw new CommandError('invalid', 'this agent runs no looks-done check')
          if (command.story === undefined) throw new CommandError('invalid', 'a looks-done check names the story to dry-run')
          const dry = await runLooksDoneWithinLimit(checks.looksDone.bind(checks), { repo: command.repo, story: command.story, pr: command.pr, sha: command.sha, repoDir }, options.checkLimitMs ?? DONE_CHECK_LIMIT_MS, runningChecks, checkSlots)
          if (dry.kind === 'untrusted') return { check: { passed: false, code: 1, sha: null, description: 'the story body is untrusted; nothing run', comment: null, closingIssueNumbers: [], untrusted: true } }
          if (dry.kind === 'node-missing') return { check: { passed: false, code: 1, sha: null, description: dry.why, comment: null, closingIssueNumbers: [] } }
          const { report } = dry
          const passed = report.failing.length === 0 && report.passing.length > 0
          return { check: { passed, code: passed ? 0 : 1, sha: dry.sha, description: `${report.passing.length} passed, ${report.failing.length} failed, ${report.notRun.length} not run`, comment: null, closingIssueNumbers: [], looksDone: report } }
        }
        const result = await runWithinLimit(command.check, checks, { repo: command.repo, pr: command.pr, sha: command.sha, repoDir }, options.checkLimitMs ?? DONE_CHECK_LIMIT_MS, runningChecks, checkSlots)
        // The run refuses before it checks anything out when the PR's head or merge commit is not the one the hub named.
        if (result.shaMismatch !== undefined) throw new CommandError('conflict', `PR #${command.pr} moved to ${result.shaMismatch.slice(0, 7)} since ${command.sha.slice(0, 7)}; nothing run`)
        const outcome = result.outcome
        // done-check reads the PR head itself; a head that moved since the hub named it ran at another commit, and the hub does not record that run against this one.
        if (outcome !== null && outcome.sha !== command.sha) throw new CommandError('conflict', `PR #${command.pr} moved to ${outcome.sha.slice(0, 7)} since ${command.sha.slice(0, 7)}`)
        const comment = outcome === null ? null : capComment(outcome.comment, CHECK_COMMENT_MAX)
        return {
          check: {
            passed: result.code === 0 && outcome !== null,
            code: result.code,
            sha: outcome?.sha ?? null,
            description: outcome === null ? 'the run did not start' : statusDescription(outcome.results),
            comment,
            closingIssueNumbers: outcome?.closingIssueNumbers ?? [],
            ...(result.noItems === true ? { noItems: true } : {}),
            ...(result.untrusted === true ? { untrusted: true } : {}),
            ...(result.awaitsDeploy === true ? { awaitsDeploy: true } : {}),
            ...(result.postDeployOnly === true ? { postDeployOnly: true } : {}),
            ...(result.unsetVariableItems === undefined ? {} : { unsetVariableItems: result.unsetVariableItems }),
          },
        }
      }
      // docketship#2855: the hub's limit on a done-check run fired; end the run now. A run that is not in flight (finished, or never started here) is a no-op.
      case 'check-abort': {
        if (options.checks === undefined) throw new CommandError('invalid', 'this agent runs no check command')
        runningChecks.get(runningKey(command))?.abort(new Error(`the done-check of ${command.repo}#${command.pr} was aborted: the hub's limit on the run fired`))
        return {}
      }
      // #2361: the bridge's setup, theme and settings reads and writes, run on this machine.
      case 'machine': {
        const machine = options.machine
        if (machine === undefined) throw new CommandError('invalid', 'this agent runs no machine command')
        return { machine: await machine.run(command.op, command.body) }
      }
      case 'open': {
        const env = command.environmentId ?? options.environmentId()
        if (env === null) throw new CommandError('t3-unreachable', 'T3 environment id is not known yet')
        await options.openThread(threadUrl(env, command.threadId))
        return {}
      }
    }
  }

  return {
    kinds: ['answer', ...(options.checks === undefined ? [] : ['check', 'check-abort']), ...(options.machine === undefined ? [] : ['machine']), ...(options.worktrees === undefined ? [] : ['worktree-clear', 'worktree-dirty', 'worktrees-dirty']), ...(options.verify === undefined || options.worktrees === undefined ? [] : ['verify']), ...(options.journeys === undefined ? [] : ['journey-run']), 'stop-wakes', ...(options.pendingUserInputIds === undefined ? [] : ['dismiss-question']), ...(client.messageReceipt === undefined ? [] : ['receipt']), ...(options.digest === undefined ? [] : ['digest'])],
    async run(command, known, machineId, progress) {
      try {
        return await dispatch(command, known, machineId, progress)
      } catch (error) {
        if (error instanceof CommandError) throw error
        // docketship#4467: a T3Error with no outcome is an unknown one (a timeout, a dropped socket; reqts/row-lifecycle.md §5.2), and the reply says so.
        if (error instanceof T3Error) throw new CommandError(error.outcome === 'unreachable' ? 't3-unreachable' : 'internal', error.message, error.outcome ?? 'unknown')
        throw new CommandError('internal', error instanceof Error ? error.message : String(error))
      }
    },
  }
}
