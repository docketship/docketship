import type { T3Client } from './client.js'
import { T3Error } from './errors.js'

export interface UnarchiveHooks {
  /** True when docketship archived `threadId` (its ledger, or the agent's own record) and nothing unarchived it since. */
  archivedByDocketship(threadId: string): boolean
  /** Called after `threadId` is unarchived, so docketship stops counting it as archived by itself. */
  unarchived(threadId: string): void
}

/**
 * The commands T3 turns away on an archived thread, or accepts and never runs. T3 `origin/main` `Orchestrator.ts`: `thread.settle` is rejected (:3382-3399),
 * and a message to the thread queues a run that `queued-run.start` never starts (:1722, :13610). Not wrapped, because T3 accepts them on an archived thread:
 * `run.interrupt`, `thread.delete`, `thread.pull-request.watch` with `watching: false` (only `watching: true` is rejected, :3295) and `scheduledTasks.delete`.
 */
const COMMANDS = ['settleThread', 'dispatchMessage'] as const

/**
 * docketship#2148: a command to a thread docketship archived is preceded by `thread.unarchive` (command id `<commandId>:unarchive`). An unarchive T3 rejects
 * as "not archived" means someone already restored the thread, so the command goes on. A thread docketship did not archive is never unarchived: when T3
 * rejects the command because the thread is archived, it fails with a message saying so and nothing is retried.
 */
export type UnarchivableClient = Pick<T3Client, 'settleThread' | 'dispatchMessage'> & Partial<Pick<T3Client, 'unarchiveThread'>>

export function withUnarchive<C extends UnarchivableClient>(client: C, hooks: UnarchiveHooks): C {
  const unarchive = client.unarchiveThread
  if (unarchive === undefined) return client
  const wrapped: Record<string, unknown> = { ...client }
  for (const name of COMMANDS) {
    const send = client[name] as ((input: { commandId: string; threadId: string }) => Promise<unknown>) | undefined
    if (send === undefined) continue
    wrapped[name] = async (input: { commandId: string; threadId: string }) => {
      if (hooks.archivedByDocketship(input.threadId)) {
        try {
          await unarchive.call(client, { commandId: `${input.commandId}:unarchive`, threadId: input.threadId })
        } catch (error) {
          if (!/not archived/i.test(error instanceof Error ? error.message : String(error))) throw error
        }
        hooks.unarchived(input.threadId)
      }
      try {
        return await send.call(client, input)
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        if (/\barchived\b/i.test(text)) throw new T3Error(`thread ${input.threadId} was archived by hand and docketship does not unarchive it (T3: ${text})`, { cause: error, outcome: 'rejected' })
        throw error
      }
    }
  }
  return wrapped as unknown as C
}
