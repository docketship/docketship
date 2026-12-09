// docketship#2292: the settled threads a launch brief's context bundle lists, as the bridge's ThreadContext.history reads them (src/launch/thread-context.ts), here from the threads the agents report.
// A thread belongs to a row when the ledger (own, foreign or adopted) links it to the row's subject key or a one-hop neighbor's.
import type { AgentLinkThread } from '@docketship/contracts'
import { neighborKeys, subjectKey, type History } from '../../../src/templates/context-bundle.ts'
import type { LedgerSnapshot } from '../../../src/core/model.ts'
import type { ActionTarget } from './rows/action-target.ts'
import { finalAssistantMessage } from '../../../src/core/message-text.ts'
import { errorMessage } from '../../../src/util/errors.ts'

/** The assistant's last finished message, or null when the thread has none. */
const finalTextOf = (thread: AgentLinkThread): string | null => finalAssistantMessage(thread.messages)?.text ?? null

export const launchHistory = async (threads: { list(): Promise<readonly AgentLinkThread[]> }, ledger: LedgerSnapshot, option: ActionTarget): Promise<History> => {
  try {
    const subjects = new Set([subjectKey(option), ...neighborKeys(option)])
    const linked = new Set<string>([
      ...[...ledger.launches, ...(ledger.foreign ?? [])].filter((l) => subjects.has(l.subjectKey)).map((l) => l.threadId),
      ...Object.entries(ledger.adopted).filter(([, subject]) => subjects.has(subject)).map(([threadId]) => threadId),
    ])
    return (await threads.list())
      .filter((t) => linked.has(t.threadId) && t.settledAt !== null && t.deletedAt === null)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .map((t) => ({ threadId: t.threadId, title: t.title, finalText: finalTextOf(t) }))
  } catch (error) {
    return { unavailable: errorMessage(error) }
  }
}
