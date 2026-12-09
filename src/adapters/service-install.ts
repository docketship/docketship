// docketship#2345: writes a service plan's files and runs its load commands. `docketship join` (the agent) and `docketship setup` (the hub and the agent) share it.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { AgentServicePlan } from '../onboard/agent-service.js'
import { errorMessage } from '../util/errors.js'
import { runProgram } from './process.js'

const COMMAND_TIMEOUT_MS = 30_000

/** Writes the plan's files (and the state directory and the plan's own directories, such as the launchd log directory), then runs its commands. A command marked `ignoreFailure` may fail. */
export async function applyServicePlan(plan: Extract<AgentServicePlan, { ok: true }>, home: string): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    mkdirSync(join(home, '.local', 'state', 'docketship'), { recursive: true })
    for (const dir of plan.dirs) mkdirSync(dir, { recursive: true })
    for (const file of plan.files) {
      mkdirSync(dirname(file.path), { recursive: true })
      writeFileSync(file.path, file.content, { mode: file.mode })
    }
    for (const command of plan.commands) {
      try {
        await runProgram(command.file, command.args, { timeoutMs: COMMAND_TIMEOUT_MS })
      } catch (error) {
        if (command.ignoreFailure !== true) throw error
      }
    }
  } catch (error) {
    return { ok: false, message: errorMessage(error) }
  }
  return { ok: true }
}
