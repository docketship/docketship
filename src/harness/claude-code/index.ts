// Claude Code behind the `SessionHarness` seam (src/harness/types.ts), with no T3 in the path. A session is a Claude Code session id in a worktree; each turn is one `claude -p` process
// (`--session-id` for the first turn, `--resume` for the rest). The processes run through an injected `ClaudeProcessRunner`, so this file spawns nothing itself (src/adapters/claude-harness.ts is the real runner).
import { ports } from '../../ports/index.js'
import type { HarnessAnswer, HarnessLaunchSpec, HarnessMessage, HarnessRun, HarnessSession, HarnessSessionSnapshot, ModelInfo, OpenTarget, SessionHarness } from '../types.js'

/** How one `claude` process ended. `exitCode` is null when a signal ended it. */
export interface ClaudeRunResult {
  exitCode: number | null
  signal: string | null
  /** The last part of the process's stderr. */
  stderr: string
}

/** One running `claude` process. `done` rejects when the process cannot start or errors; it resolves with the exit otherwise. */
interface ClaudeRun {
  done: Promise<ClaudeRunResult>
  /** Interrupts the process, as Ctrl-C does. */
  abort(): void
}

export interface ClaudeProcessRunner {
  /** Starts `claude <args>` in `opts.cwd` (the runner's own directory when absent). Throws when the process cannot be created at all. */
  spawn(args: readonly string[], opts: { cwd?: string }): ClaudeRun
}

/** A turn that ended in an error: a non-zero exit that the harness did not cause, or a process that failed to start. */
export interface ClaudeRunFailure {
  sessionId: string
  exitCode: number | null
  signal: string | null
  /** The process's stderr, or the error's message when the process never ran. */
  message: string
}

export interface ClaudeCodeHarnessOptions {
  runner: ClaudeProcessRunner
  /** `--model` for a turn whose spec names no model. Absent: no `--model` flag, so Claude Code uses its own default. */
  defaultModel?: string
  /** `--permission-mode` for every turn. Default `bypassPermissions`, the counterpart of the T3 adapter's `full-access` runtime mode. */
  permissionMode?: string
  /** What `listModels` returns. Default: the `sonnet`, `opus` and `haiku` aliases `--model` accepts. */
  models?: readonly ModelInfo[]
  /** Called once per failed turn. Absent: a failure is not reported. */
  onRunFailed?: (failure: ClaudeRunFailure) => void
  /** Called after a session's record changes (a turn asked for, started or ended; a settle). Absent: nobody is told, and a reader polls `observe()`. */
  onChange?: () => void
  /** The clock `observe()` stamps runs, messages and settles with. Default: the installed `Clock` port. */
  now?: () => Date
}

const DEFAULT_PERMISSION_MODE = 'bypassPermissions'
const DEFAULT_MODELS: readonly ModelInfo[] = [
  { id: 'sonnet', label: 'Sonnet', provider: 'anthropic', enabled: true },
  { id: 'opus', label: 'Opus', provider: 'anthropic', enabled: true },
  { id: 'haiku', label: 'Haiku', provider: 'anthropic', enabled: true },
]
/** `claude --session-id` takes only a UUID. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The newest messages a session keeps for `observe()`; the link carries the newest few only. */
const MESSAGES_KEPT = 6
/** The settled sessions `observe()` still reports, newest first; an older one is forgotten so a long-lived agent holds a bounded list. */
const SETTLED_KEPT = 200

interface SessionState {
  cwd: string | undefined
  model: string | undefined
  /** The turn that is running now. */
  active: ClaudeRun | undefined
  /** Resolves when every turn queued so far has ended. */
  tail: Promise<void>
  settled: boolean
  /** What `observe()` reports. `runs` and `messages` are the session's own record, written as turns are asked for, started and ended. */
  record: { title: string; branch: string | null; createdAt: string; updatedAt: string; settledAt: string | null; runs: HarnessRun[]; messages: HarnessMessage[] }
}

export function createClaudeCodeHarness(options: ClaudeCodeHarnessOptions): SessionHarness {
  const { runner } = options
  const permissionMode = options.permissionMode ?? DEFAULT_PERMISSION_MODE
  const sessions = new Map<string, SessionState>()
  /** Sessions `settle()` ended, kept for `observe()` so the hub reads the settle; oldest first. */
  const settledRecords = new Map<string, { state: SessionState }>()
  const now = options.now ?? ((): Date => new Date(ports().clock.now()))
  const stamp = (): string => now().toISOString()

  const touch = (state: SessionState): void => {
    state.record.updatedAt = stamp()
    options.onChange?.()
  }
  /** Records a turn that was asked for: its message and its run, `queued` until it starts. */
  const recordTurn = (sessionId: string, state: SessionState, text: string): HarnessRun => {
    const at = stamp()
    const ordinal = state.record.runs.length + 1
    const run: HarnessRun = { runId: `${sessionId}:${ordinal}`, ordinal, status: 'queued', requestedAt: at }
    state.record.runs.push(run)
    state.record.messages.push({ id: `${sessionId}:m${ordinal}`, role: 'user', text, createdAt: at })
    if (state.record.messages.length > MESSAGES_KEPT) state.record.messages.splice(0, state.record.messages.length - MESSAGES_KEPT)
    touch(state)
    return run
  }

  const flags = (model: string | undefined): string[] => ['--permission-mode', permissionMode, ...(model === undefined ? [] : ['--model', model])]

  const requireSession = (sessionId: string): SessionState => {
    const state = sessions.get(sessionId)
    if (state === undefined) throw new Error(`unknown session ${sessionId}: this harness did not start it, or it is settled`)
    return state
  }

  /** Waits for one turn to end, reports a failure, and clears the session's active run. */
  const watch = async (sessionId: string, state: SessionState, run: ClaudeRun, aborted: () => boolean, record: HarnessRun): Promise<void> => {
    try {
      const result = await run.done
      if (aborted()) record.status = 'interrupted'
      else if (result.exitCode === 0) record.status = 'completed'
      else {
        record.status = 'failed'
        record.error = result.stderr.trim() === '' ? `claude exited with ${result.exitCode ?? result.signal ?? 'an error'}` : result.stderr.trim()
        options.onRunFailed?.({ sessionId, exitCode: result.exitCode, signal: result.signal, message: result.stderr })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      record.status = 'failed'
      record.error = message
      options.onRunFailed?.({ sessionId, exitCode: null, signal: null, message })
    } finally {
      if (state.active === run) state.active = undefined
      touch(state)
    }
  }

  /** Starts one turn. A spawn that throws propagates to the caller. */
  const startTurn = (sessionId: string, state: SessionState, args: readonly string[], record: HarnessRun): Promise<void> => {
    const run = runner.spawn(args, state.cwd === undefined ? {} : { cwd: state.cwd })
    let aborted = false
    state.active = { done: run.done, abort: () => ((aborted = true), run.abort()) }
    record.status = 'running'
    touch(state)
    return watch(sessionId, state, state.active, () => aborted, record)
  }

  /** Queues a resumed turn after the turns already queued; it is skipped when the session settles first. */
  const queueTurn = (sessionId: string, state: SessionState, text: string): void => {
    const record = recordTurn(sessionId, state, text)
    state.tail = state.tail.then(async () => {
      if (state.settled) return
      try {
        await startTurn(sessionId, state, ['-p', text, '--resume', sessionId, '--output-format', 'stream-json', ...flags(state.model)], record)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        record.status = 'failed'
        record.error = message
        touch(state)
        options.onRunFailed?.({ sessionId, exitCode: null, signal: null, message })
      }
    })
  }

  return {
    kind: 'claude-code',
    async listModels(): Promise<ModelInfo[]> {
      return (options.models ?? DEFAULT_MODELS).map((model) => ({ ...model }))
    },
    async start(spec: HarnessLaunchSpec): Promise<HarnessSession> {
      if (!UUID.test(spec.sessionId)) throw new Error(`claude --session-id takes a UUID; got ${spec.sessionId}`)
      // The contract: a session that already holds the id is reused, and the prompt goes to it as the next message.
      const existing = sessions.get(spec.sessionId)
      if (existing !== undefined) {
        queueTurn(spec.sessionId, existing, spec.prompt)
        return { id: spec.sessionId, status: 'running' }
      }
      const at = stamp()
      const state: SessionState = {
        cwd: spec.cwd,
        model: spec.model?.model ?? options.defaultModel,
        active: undefined,
        tail: Promise.resolve(),
        settled: false,
        record: { title: spec.title, branch: spec.branch ?? null, createdAt: at, updatedAt: at, settledAt: null, runs: [], messages: [] },
      }
      const record = recordTurn(spec.sessionId, state, spec.prompt)
      // The first turn's spawn runs before the session is registered, so a spawn that throws leaves no session behind.
      const first = startTurn(spec.sessionId, state, ['-p', spec.prompt, '--output-format', 'stream-json', '--session-id', spec.sessionId, ...flags(state.model)], record)
      sessions.set(spec.sessionId, state)
      state.tail = first
      return { id: spec.sessionId, status: 'running' }
    },
    async send(sessionId, text) {
      queueTurn(sessionId, requireSession(sessionId), text)
    },
    async interrupt(sessionId) {
      const run = sessions.get(sessionId)?.active
      if (run === undefined) return false
      run.abort()
      return true
    },
    async answer(sessionId, answer: HarnessAnswer) {
      const lines = Object.entries(answer.answers).map(([question, text]) => `${question}: ${text}`)
      queueTurn(sessionId, requireSession(sessionId), [`Answer to request ${answer.requestId}:`, ...lines].join('\n'))
    },
    async settle(sessionId) {
      const state = sessions.get(sessionId)
      if (state === undefined) return
      state.settled = true
      // A turn still waiting behind the running one never starts.
      for (const run of state.record.runs) if (run.status === 'queued') run.status = 'cancelled'
      state.active?.abort()
      state.record.settledAt = stamp()
      touch(state)
      sessions.delete(sessionId)
      settledRecords.set(sessionId, { state })
      for (const oldest of [...settledRecords.keys()].slice(0, Math.max(0, settledRecords.size - SETTLED_KEPT))) settledRecords.delete(oldest)
    },
    async observe(): Promise<HarnessSessionSnapshot[]> {
      const snapshot = (id: string, state: SessionState): HarnessSessionSnapshot => ({
        id,
        title: state.record.title,
        cwd: state.cwd ?? null,
        branch: state.record.branch,
        createdAt: state.record.createdAt,
        updatedAt: state.record.updatedAt,
        settledAt: state.record.settledAt,
        runs: state.record.runs.map((run) => ({ ...run })),
        messages: state.record.messages.map((message) => ({ ...message })),
      })
      return [...[...sessions].map(([id, state]) => snapshot(id, state)), ...[...settledRecords].map(([id, { state }]) => snapshot(id, state))]
    },
    openTarget(sessionId): OpenTarget | null {
      const state = sessions.get(sessionId)
      if (state === undefined) return null
      return { kind: 'command', argv: ['claude', '--resume', sessionId], ...(state.cwd === undefined ? {} : { cwd: state.cwd }) }
    },
  }
}
