// docketship#2952: the shape `GET /api/order/<repo>` answers (packages/hub/src/order-service.ts), as the priority view reads it.
import type { EpicPhase } from '../core/epic-phase.js'
import type { StoryState } from '../core/story-state.js'
import type { RepoOrder } from '../core/story-order.js'

export interface OrderView {
  order: RepoOrder
  /** Each open epic by ref (`owner/repo#N`). */
  epics: Record<string, { number: number; title: string; url: string; phase: EpicPhase | null; /** Stories closed as done: the done squares of the epic's band. */ closed: Array<{ number: number; title: string; url: string }> }>
  /** Each open story of an open epic by ref. `blockedBy` holds its open blockers as refs, in any repo. */
  stories: Record<string, { number: number; title: string; url: string; labels: string[]; epic: string; blockedBy: string[]; state: StoryState; /** What holds a `blocked` story (`after epic #2005`, `held until 2026-11-13`), or why a `ready` story has not started (`not approved`, `autostart off`, `autostart paused`, `load hold`, `slots full`, `hourly budget spent`); null for any other story. */ note: string | null }>
  /** Stories that block each other; none of them has a limit from the others. */
  cycles: string[][]
}

export interface PriorityApi {
  /** The repos the owner may order: the autostart list, in its order. */
  repos(): Promise<string[]>
  load(repo: string): Promise<OrderView>
  /** Stores `order`; throws the hub's message for a 409 (stale version) or a 422 (a story above its blocker). */
  save(repo: string, order: RepoOrder): Promise<OrderView>
}
