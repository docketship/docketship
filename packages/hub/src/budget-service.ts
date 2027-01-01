// docketship#2363: the hub's `budget` service. `POST /api/limits/budget:turn` counts one turn for a story in the shared `story-budget:` log through the bridge's own `recordStoryTurn`,
// and answers as the bridge's `POST /api/limits/budget:turn` does, so the goal Stop hook reads one shape from either.
import { BadRequest, MethodNotAllowed, NotImplemented } from '@feathersjs/errors'
import { recordStoryTurn, type StoryBudget } from '../../../src/budget/story-budget.ts'
import { serviceSchemas } from './schemas.ts'

export class BudgetService {
  constructor(private readonly budget: Pick<StoryBudget, 'recordTurn' | 'limits'> | undefined) {}

  /** Feathers' Express layer treats an object with no standard method as middleware, so this service carries one; `methods: ['turn']` keeps it unreachable over HTTP. */
  async find(): Promise<never> {
    throw new MethodNotAllowed('/api/limits/budget declares only the "turn" method')
  }

  async turn(data: unknown): Promise<Awaited<ReturnType<typeof recordStoryTurn>>> {
    const parsed = serviceSchemas['limits/budget'].turn.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('story: expected owner/repo#N', { issues: parsed.error.issues })
    if (this.budget === undefined) throw new NotImplemented('This hub has no shared store to count a story\'s turns in')
    return recordStoryTurn(this.budget, parsed.data.story)
  }
}
