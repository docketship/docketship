// docketship#5573: the agent's backend for `--harness claude-code`: sessions are `claude -p` processes in their worktrees, commands and observation go through the harness, and nothing reads or calls T3.
// `claude-live.ts` supplies the real process runner; a test supplies a fake one.
import { createClaudeCodeHarness } from '../../../src/harness/index.js'
import type { ClaudeProcessRunner } from '../../../src/harness/claude-code/index.js'
import type { AgentT3 } from './cli.js'
import type { LaunchWorktrees } from './commands.js'
import { createHarnessAgent } from './harness-agent.js'

export interface ClaudeCodeBackendOptions {
  runner: ClaudeProcessRunner
  /** A fresh UUID: `claude --session-id` takes only a UUID. */
  newId: () => string
  now: () => Date
  warn: (message: string) => void
  /** `--model` for a turn whose launch names no Claude model. */
  defaultModel?: string
  worktrees?: LaunchWorktrees
}

export function createClaudeCodeBackend(options: ClaudeCodeBackendOptions): AgentT3 {
  // The agent reads once per signal: the harness signals whenever a session's runs or messages change.
  const listeners = new Set<() => void>()
  const harness = createClaudeCodeHarness({
    runner: options.runner,
    now: options.now,
    ...(options.defaultModel === undefined ? {} : { defaultModel: options.defaultModel }),
    onChange: () => listeners.forEach((listener) => listener()),
    onRunFailed: (failure) => options.warn(`agent: claude session ${failure.sessionId} ended with ${failure.exitCode ?? failure.signal ?? 'an error'}: ${failure.message.trim()}`),
  })
  const { commands, reader } = createHarnessAgent({ harness, newId: options.newId, now: options.now, warn: options.warn, ...(options.worktrees === undefined ? {} : { worktrees: options.worktrees }) })
  return {
    reader,
    commands,
    environmentId: null,
    harness,
    watch: (onChange) => {
      listeners.add(onChange)
      return () => void listeners.delete(onChange)
    },
  }
}
