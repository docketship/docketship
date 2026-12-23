// docketship#5573: the real wiring behind `docketship agent run --harness claude-code`; t3-live.ts loads it before it reads any T3 setting.
// docketship#5577: the agent holds no T3 here (no T3 client, token, database or server). Its sessions run through the harness (`claude-code-backend.ts`); the hub's `check`, `check-abort`, `verify`,
// `worktree-clear`, `worktree-dirty`, `worktrees-dirty`, `journey-run` and `machine` commands read git, the shell and this machine's registry, so the T3 command table serves them over a client whose every call fails `invalid`.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createClaudeProcessRunner } from '../../../src/adapters/claude-harness.js'
import type { Config } from '../../../src/config/config.js'
import { BATCH_LOG_DIR } from '../../../src/core/batch-check-commands.js'
import { executeDoneCheck, realDoneCheckIo } from '../../../src/done-check/done-check.js'
import type { ClaudeProcessRunner } from '../../../src/harness/claude-code/index.js'
import { ports } from '../../../src/ports/index.js'
import { nodeGitRunner } from '../../../src/producer/common/git.js'
import type { AgentT3 } from './cli.js'
import { createCheckRuns } from './check-runs.js'
import { createClaudeCodeBackend } from './claude-code-backend.js'
import { CommandError, createT3Commands, type CheckRuns, type T3CommandClient, type T3Commands, type T3CommandsOptions } from './commands.js'
import { createLocalJourneys } from './local-wiring.js'
import { realMachineOps } from './machine-live.js'
import { registryCheckouts } from './registry-checkout.js'
import { createVerifyRuns } from './verify-runs.js'

const DOCKER_TIMEOUT_MS = 5 * 60_000

/** The hub commands the T3 command table serves here; every other kind (`launch`, `message`, `settle`, ...) goes to the harness. */
const LOCAL_KINDS: ReadonlySet<string> = new Set(['check', 'check-abort', 'verify', 'worktree-clear', 'worktree-dirty', 'worktrees-dirty', 'journey-run', 'machine'])

/** The T3 calls a local command can make, each failing `invalid`: this agent has no T3 to call. */
const noT3 = (): never => {
  throw new CommandError('invalid', 'this agent runs the claude-code harness and has no T3, so it cannot run a command on a T3 thread')
}
const noT3Client: T3CommandClient = {
  launchThread: async () => noT3(),
  deleteThread: async () => noT3(),
  settleThread: async () => noT3(),
  archiveThread: async () => noT3(),
  unarchiveThread: async () => noT3(),
  dispatchMessage: async () => noT3(),
  interruptRun: async () => noT3(),
}

export interface ClaudeCodeAgentOptions {
  hub: string
  config: Config
  /** The `claude` process runner behind the harness. Default: the real one. */
  runner?: ClaudeProcessRunner
  /** This machine's registry checkout of an `owner/name` repo, read when a command arrives. Default: the registry the config names. */
  checkoutFor?: (repo: string) => string | undefined
  /** The done-check runner. Default: the bridge's own done-check over the registry projects. */
  checks?: CheckRuns
  /** The journey host behind `journey-run`. Default: the one over this machine's docketship checkout. */
  journeys?: T3CommandsOptions['journeys']
}

/** The agent for `--harness claude-code`: the harness runs its sessions, and the commands that need no T3 run as the T3 agent runs them. */
export function createClaudeCodeAgent(options: ClaudeCodeAgentOptions): AgentT3 {
  const { config } = options
  const registry = registryCheckouts(config)
  const checkoutFor = options.checkoutFor ?? registry.checkoutFor
  const local = createLocalJourneys(checkoutFor)
  const worktrees = { git: nodeGitRunner(), checkoutFor, stateDir: config.stateDir, now: () => new Date().toISOString(), clonesDir: join(config.stateDir, 'clones') }
  const backend = createClaudeCodeBackend({
    runner: options.runner ?? createClaudeProcessRunner(),
    newId: randomUUID,
    now: () => new Date(),
    warn: (message) => console.warn(message),
    // The T3 default names a model of one of T3's providers; only a Claude one is a valid `--model`.
    ...(config.default.modelSelection.instanceId === 'claudeAgent' ? { defaultModel: config.default.modelSelection.model } : {}),
    worktrees,
  })
  const t3Local = createT3Commands({
    client: noT3Client,
    newId: randomUUID,
    openThread: async () => noT3(),
    environmentId: () => null,
    warn: (message) => console.warn(message),
    ...(config.maxConcurrentChecks === undefined ? {} : { maxConcurrentChecks: config.maxConcurrentChecks }),
    checks: options.checks ?? createCheckRuns({ projects: registry.registryProjects, execute: executeDoneCheck, io: realDoneCheckIo, now: () => new Date(), batchLogDir: join(config.stateDir, BATCH_LOG_DIR) }),
    verify: createVerifyRuns(),
    machine: realMachineOps({ config, hub: options.hub }),
    journeys: options.journeys ?? local.journeys,
    docker: { run: (args, opts) => ports().env.run('docker', args, { timeoutMs: DOCKER_TIMEOUT_MS, ...opts }) },
    worktrees,
  })
  const commands: T3Commands = {
    kinds: [...new Set([...(backend.commands.kinds ?? []), ...(t3Local.kinds ?? []).filter((kind) => LOCAL_KINDS.has(kind))])],
    run: (command, known, machineId, progress) => (LOCAL_KINDS.has(command.kind) ? t3Local.run(command, known, machineId, progress) : backend.commands.run(command, known, machineId, progress)),
  }
  return { ...backend, commands, close: local.close }
}

/** `docketship agent run --harness claude-code`: the agent over the real `claude` runner and this machine's registry. */
export const realClaudeCode = (input: { hub: string; readConfig: () => Config }): AgentT3 => createClaudeCodeAgent({ hub: input.hub, config: input.readConfig() })
