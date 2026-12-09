import type { History } from '../templates/context-bundle.js'
import type { ActionTarget } from '../../packages/hub/src/rows/action-target.js'

/** INBOX-11: the bridge's record of which thread worked on which row, joined with T3's settled threads. */
export interface ThreadContext {
  /** Writes `threadId -> subject key` for `option` (before the launch call). May throw; the runner warns and launches anyway. */
  record(threadId: string, option: ActionTarget, at: string): void
  /** Settled threads linked to `option` or a neighbor, newest first. Never throws: a failed read returns `{ unavailable }`. */
  history(option: ActionTarget): History
}
