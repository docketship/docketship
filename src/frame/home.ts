// #3322: the picker home's card summaries, computed on the frame server so the frame page only paints. `homeOf()` runs the same functions the home page runs
// (`src/core/home-summary.ts`, `ownerQueue` in `src/core/attention.ts`) over the hub's `/api/env` body, its needs-you rows and the bug count of its repos.
import type { EnvView } from '../../packages/hub/src/env-service.js'
import { ownerQueue, needsYouTotal, type AttentionRow } from '../core/attention.js'
import { backlogSummary, healthSummary, needsCardSummary, paceSummary } from '../core/home-summary.js'
import type { FrameHome } from '@docketship/contracts'

/** How many needs-you titles the frame lists. */
const TOP_ROWS = 3

interface HomeInputs {
  env: Pick<EnvView, 'machines' | 'chips' | 'ci' | 'workLeft'>
  /** The rows of the hub's `needs-you` section. */
  needsRows: readonly AttentionRow[]
  /** Bugs the home lists across every repo (`GET /api/bugs`, `listed.length`, summed). */
  bugs: number
  /** #3398: the open typed asks the home lists as ask cards (`GET /api/asks`, `length`). */
  asks: number
}

export function homeOf({ env, needsRows, bugs, asks }: HomeInputs): FrameHome {
  const queue = ownerQueue(needsRows)
  return {
    health: healthSummary(env.machines),
    pace: paceSummary(env.chips, env.ci.filter((c) => c.off).length),
    backlog: backlogSummary({ days: env.workLeft.days, epics: env.workLeft.epics.length }),
    // #3398: the home passes its ask cards as the answers count, so a card with no waiting row reads them the way the home card does.
    needs: { count: needsYouTotal(needsRows), summary: needsCardSummary(needsYouTotal(needsRows), asks, bugs), top: queue.slice(0, TOP_ROWS).map((row) => ({ title: row.title ?? '', repo: row.repo, question: row.presentation.decision?.question ?? row.title ?? '', threadUrl: row.threadUrl ?? null })) },
  }
}
