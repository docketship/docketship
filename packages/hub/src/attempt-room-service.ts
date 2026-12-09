// docketship#4105: the hub's `rows/:id/attempt-room` service. How many launches the story's current budget window has left, so the page lists "Start N attempts" only for a story with
// room for 2 or more (reqts/parallel-attempts.md "Budget"). The read opens no window and parks nothing, as `roomForGroup` in row-launch-verbs.ts reads it.
import { BadRequest } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { StoryBudget } from '../../../src/budget/story-budget.js'
import { RowIdSchema } from './schemas.ts'

export interface AttemptRoomResult {
  /** The launches the window has left, never below 0; null when the hub keeps no story budget. */
  launchesLeft: number | null
}

export class AttemptRoomService {
  constructor(private readonly budget: Pick<StoryBudget, 'limits' | 'spend'> | undefined) {}

  /** `GET /api/rows/{id}/attempt-room`. The id is a story subject key, URL-encoded as the page sends it for the row log. */
  async find(params: Params): Promise<AttemptRoomResult> {
    const raw: unknown = params.route?.id
    if (typeof raw !== 'string' || raw === '') throw new BadRequest('A row id is required: GET /api/rows/{id}/attempt-room')
    let key: string
    try {
      key = decodeURIComponent(raw)
    } catch {
      throw new BadRequest('The row id in the path is not valid URL encoding')
    }
    const parsed = RowIdSchema.safeParse(key)
    if (!parsed.success) throw new BadRequest(parsed.error.issues[0]?.message ?? 'The row id is not a subject key')
    if (!parsed.data.startsWith('story:')) throw new BadRequest(`rows/{id}/attempt-room works on a story row; ${parsed.data} is not one`)
    if (this.budget === undefined) return { launchesLeft: null }
    const spent = await this.budget.spend(parsed.data)
    return { launchesLeft: Math.max(0, this.budget.limits.launches - spent.launches) }
  }
}
