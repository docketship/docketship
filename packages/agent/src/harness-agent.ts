// docketship#5573: the agent's commands and thread reader over a `SessionHarness` (src/harness/types.ts), with no T3 client and no T3 database. `docketship agent run --harness claude-code` wires
// this in place of `createT3Commands` and `createT3ThreadReader`. The commands run the hub's session commands through the harness; the reader reports `harness.observe()` as the link's threads.
import { ThreadSchema, type AgentLinkThread, type HubToAgentMessage } from '@docketship/contracts'
import type { HarnessSessionSnapshot, SessionHarness } from '../../../src/harness/index.js'
import { CommandError } from './command-error.js'
import type { CommandResult, LaunchWorktrees, T3Commands } from './commands.js'
import { createLaunchPrep, launchRecord } from './launch-prep.js'
import type { ThreadReader } from './reader.js'

type Command = Exclude<HubToAgentMessage, { kind: 'resume' | 'welcome' }>

/** The hub chooses a thread id (a `dk.` id) that Claude Code cannot take as `--session-id`, so each thread is bound to a session id the harness takes. The binding lives as long as the agent does, as the harness's sessions do. */
interface SessionIds {
  sessionOf(threadId: string): string | undefined
  threadOf(sessionId: string): string
  bind(threadId: string, sessionId: string): void
  unbind(threadId: string): void
}

function createSessionIds(): SessionIds {
  const bySession = new Map<string, string>()
  const byThread = new Map<string, string>()
  return {
    sessionOf: (threadId) => byThread.get(threadId),
    threadOf: (sessionId) => bySession.get(sessionId) ?? sessionId,
    bind(threadId, sessionId) {
      byThread.set(threadId, sessionId)
      bySession.set(sessionId, threadId)
    },
    unbind(threadId) {
      const sessionId = byThread.get(threadId)
      byThread.delete(threadId)
      if (sessionId !== undefined) bySession.delete(sessionId)
    },
  }
}

export interface HarnessAgentOptions {
  harness: SessionHarness
  /** A fresh session id the harness accepts (a UUID for Claude Code). */
  newId: () => string
  now: () => Date
  /** docketship#2231: set, a `launch` with `worktree.prepare` prepares its worktree here, as the T3 commands do. Absent, such a launch fails with `invalid`. */
  worktrees?: LaunchWorktrees
  /** Opens a `uri` or `url` target of the harness on this machine. Absent: an `open` command for such a target fails with `invalid`. */
  openTarget?: (target: { kind: 'url'; url: string } | { kind: 'uri'; uri: string }) => Promise<void>
  warn?: (message: string) => void
}

export interface HarnessAgent {
  commands: T3Commands
  reader: ThreadReader
}

/** The model a launch asks for, when it names one of Claude's: another provider's model is not a valid `--model`. */
const claudeModel = (selection: { instanceId: string; model: string } | undefined): { id: string; model: string } | undefined =>
  selection !== undefined && selection.instanceId === 'claudeAgent' ? { id: selection.instanceId, model: selection.model } : undefined

/** One harness session as the link's thread. Null when the result fails the link schema. */
export function mapSession(snapshot: HarnessSessionSnapshot, threadId: string): AgentLinkThread | null {
  const candidate: AgentLinkThread = {
    threadId,
    title: snapshot.title,
    projectId: null,
    createdAt: snapshot.createdAt,
    updatedAt: snapshot.updatedAt,
    settledAt: snapshot.settledAt,
    archivedAt: null,
    deletedAt: null,
    branch: snapshot.branch,
    worktreePath: snapshot.cwd,
    parentThreadId: null,
    runs: snapshot.runs.map((run) => ({ status: run.status, ordinal: run.ordinal, requestedAt: run.requestedAt, runId: run.runId, ...(run.error === undefined ? {} : { error: run.error }) })),
    messages: snapshot.messages.map((message) => ({ id: message.id, role: message.role, createdAt: message.createdAt, text: message.text, streaming: false, createdBy: null })),
    openUserInput: null,
    subagents: [],
    modelSelection: null,
    lastVisitedAt: null,
    relationshipToParent: null,
    pullRequests: [],
  }
  const checked = ThreadSchema.safeParse(candidate)
  return checked.success ? checked.data : null
}

export function createHarnessAgent(options: HarnessAgentOptions): HarnessAgent {
  const { harness } = options
  const ids = createSessionIds()
  const launchPrep = createLaunchPrep(options.worktrees, options.newId)
  const unsupported = (kind: string): CommandError => new CommandError('invalid', `this agent runs ${harness.kind} sessions only and does not serve a ${kind} command`)

  /** The session of a thread the agent reported: not-found when the agent holds none, conflict when it settled. */
  const sessionOf = (threadId: string, known: ReadonlyMap<string, { settledAt: string | null }>): string => {
    const session = ids.sessionOf(threadId)
    if (session === undefined) throw new CommandError('not-found', `thread ${threadId} is not held by this agent`)
    const thread = known.get(threadId)
    if (thread?.settledAt != null) throw new CommandError('conflict', `thread ${threadId} was settled at ${thread.settledAt}`)
    return session
  }

  async function dispatch(command: Command, known: ReadonlyMap<string, AgentLinkThread>, progress?: (step: 'thread') => void): Promise<CommandResult> {
    switch (command.kind) {
      case 'launch': {
        if (command.sandbox === 'container') throw new CommandError('invalid', `this agent has no docker runner for sandbox: container with ${harness.kind} sessions`)
        const threadId = command.threadId ?? options.newId()
        const w = command.worktree
        let cwd: string | undefined
        let branch: string | null = null
        let discard: (() => Promise<void>) | undefined
        if (w.strategy === 'existing') {
          cwd = w.path
          branch = [...known.values()].find((t) => t.worktreePath === w.path)?.branch ?? null
        } else if (w.strategy === 'new') {
          if (w.prepare === undefined) throw new CommandError('invalid', `a ${harness.kind} launch needs worktree.prepare, so the agent knows the worktree to make`)
          const prepare = w.prepare
          const root = await launchPrep.checkoutRoot(prepare.repo)
          // No T3 thread holds a worktree here: a worktree a live harness session holds is refused by the harness's own session list below.
          const live = new Set((await (harness.observe?.() ?? Promise.resolve([]))).filter((s) => s.settledAt === null).flatMap((s) => (s.cwd === null ? [] : [s.cwd])))
          const worktree = await launchPrep.place(command, prepare, root, (dir) => live.has(dir))
          await launchPrep.mark(worktree.dir, prepare)
          cwd = worktree.dir
          branch = worktree.branch
          discard = () => launchPrep.discard(root, worktree)
        }
        progress?.('thread')
        const sessionId = options.newId()
        const model = claudeModel(command.modelSelection)
        // Bound before the start: the harness signals a change as the session starts, and the reader must report it under the hub's thread id.
        ids.bind(threadId, sessionId)
        try {
          await harness.start({ sessionId, title: command.title, prompt: command.brief, ...(cwd === undefined ? {} : { cwd }), ...(branch === null ? {} : { branch }), ...(model === undefined ? {} : { model }) })
        } catch (error) {
          ids.unbind(threadId)
          await discard?.().catch((cleanup: unknown) => options.warn?.(`launch of ${threadId} failed and its worktree was not removed: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`))
          throw error
        }
        return { threadId, ...(command.launch === undefined ? {} : { launch: launchRecord(command.requestId, command.launch, threadId, branch, options.now().toISOString()) }) }
      }
      case 'answer':
      case 'message': {
        await harness.send(sessionOf(command.threadId, known), command.text)
        return {}
      }
      case 'settle': {
        await harness.settle(sessionOf(command.threadId, known))
        return {}
      }
      case 'interrupt': {
        if (!(await harness.interrupt(sessionOf(command.threadId, known)))) throw new CommandError('conflict', `thread ${command.threadId} has no active run`)
        return {}
      }
      // A harness session holds no check-back task and no PR watch: there is nothing to stop.
      case 'stop-wakes': {
        sessionOf(command.threadId, known)
        return { notes: [] }
      }
      case 'open': {
        const target = harness.openTarget(sessionOf(command.threadId, known))
        if (target === null) throw new CommandError('conflict', `thread ${command.threadId} has no place to open`)
        if (target.kind === 'command') throw new CommandError('invalid', `open this session by running ${target.argv.join(' ')}${target.cwd === undefined ? '' : ` in ${target.cwd}`}`)
        if (options.openTarget === undefined) throw new CommandError('invalid', 'this agent cannot open a session link')
        await options.openTarget(target)
        return {}
      }
      case 'delete':
        throw new CommandError('invalid', `a ${harness.kind} session cannot be deleted; settle it`)
      default:
        throw unsupported(command.kind)
    }
  }

  const commands: T3Commands = {
    kinds: ['answer', 'stop-wakes'],
    async run(command, known, _machineId, progress) {
      try {
        return await dispatch(command, known, progress)
      } catch (error) {
        if (error instanceof CommandError) throw error
        throw new CommandError('internal', error instanceof Error ? error.message : String(error))
      }
    },
  }

  const reader: ThreadReader = {
    async read() {
      if (harness.observe === undefined) return { threads: [], problem: `the ${harness.kind} harness cannot list its sessions` }
      const threads: AgentLinkThread[] = []
      for (const snapshot of await harness.observe()) {
        const mapped = mapSession(snapshot, ids.threadOf(snapshot.id))
        if (mapped === null) options.warn?.(`agent: session ${snapshot.id} does not fit the link schema; skipped`)
        else threads.push(mapped)
      }
      return { threads, problem: null }
    },
  }
  return { commands, reader }
}
