// #1078: the shared FakeT3 serves the fixtures the nightly T3 contract run records (tests/fixtures/t3-contract/).
// Reads come from the recorded responses; commands update an in-memory shell the way the real T3 does (a launch lists
// its thread). #1070 turns this one fake into the fault-injecting
// fake per port the world-state matrix drives.
import type { T3Client } from '../../../src/t3/client.js'
import type { T3Fixtures } from './t3-fixtures.js'
import { denormalizeValue } from './t3-fixtures.js'

export interface ReplayT3FromFixtures {
  t3: T3Client
  /** The methods the scenario called, in order. */
  calls: string[]
}

/** The last recorded output for a method, denormalized for this replay's own ids, dates and paths. */
function recordedOutput(fixtures: T3Fixtures, method: string, tmpRoot: string): unknown {
  const call = [...fixtures.calls].reverse().find((entry) => entry.method === method)
  if (call === undefined) throw new Error(`fixture has no recorded output for ${method}`)
  return denormalizeValue(call.output, tmpRoot)
}

/**
 * Builds a T3Client from the recorded fixtures: every read replays T3's answer, every launch lists its thread in the
 * shell, so the contract scenario (start a thread, find it in the shell, delete it) passes without a real server.
 */
export function replayT3FromFixtures(opts: { fixtures: T3Fixtures; tmpRoot: string }): ReplayT3FromFixtures {
  const { fixtures, tmpRoot } = opts
  const calls: string[] = []
  const listed: { id: string; projectId: string; worktreePath: string | null }[] = []
  const projects: { id: string; workspaceRoot: string }[] = []
  const t3: T3Client = {
    environment: () => {
      calls.push('environment')
      return Promise.resolve(recordedOutput(fixtures, 'environment', tmpRoot) as Awaited<ReturnType<T3Client['environment']>>)
    },
    assertProtocol: async () => undefined,
    shell: () => {
      calls.push('shell')
      const base = recordedOutput(fixtures, 'shell', tmpRoot) as Awaited<ReturnType<T3Client['shell']>>
      return Promise.resolve({ ...base, projects: [...projects, ...base.projects], threads: [...base.threads, ...listed] })
    },
    launchThread: (input) => {
      calls.push('launchThread')
      const threadId = input.threadId
      listed.push({ id: threadId, projectId: input.projectId, worktreePath: input.worktreePath ?? null })
      return Promise.resolve({ threadId })
    },
    deleteThread: async () => {
      calls.push('deleteThread')
      return { sequence: 1 }
    },
    settleThread: async () => ({ sequence: 1 }),
    dispatchMessage: async () => ({ sequence: 1 }),
    createProject: (input) => {
      calls.push('createProject')
      projects.push({ id: input.projectId, workspaceRoot: input.workspaceRoot })
      return Promise.resolve({ id: input.projectId, workspaceRoot: input.workspaceRoot })
    },
  }
  return { t3, calls }
}
