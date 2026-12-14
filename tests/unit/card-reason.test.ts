// docketship#209: createCardReason resolves structured question choices (`choice:0`) as well as row-action options when drafting Haiku card reasons and After this sentences.
import { describe, expect, it } from 'vitest'
import { createCardReason } from '../../packages/hub/src/card-reason.js'
import type { ActionOp, RecommendationRead, Row } from '../../src/core/model.js'

describe('createCardReason with structured question choices (docketship#209)', () => {
  it('passes the picked structured choice label and outcome to Claude Haiku and stores the returned reason and After this', async () => {
    const read: RecommendationRead = {
      question: 'Approve story #5 so automation can build it?',
      why: 'Approving starts the build.',
      options: [
        { op: 'choice:0' as ActionOp, label: 'Approve story #5', outcome: 'mark story #5 approved and start the build' },
        { op: 'choice:1' as ActionOp, label: 'Not yet', outcome: 'keep story #5 unbuilt for now' },
      ],
    }
    const calls: unknown[] = []
    const service = createCardReason({
      pickOf: () => 'choice:0',
      now: () => 1_000,
      warn: () => {},
      call: async (req) => {
        calls.push(req)
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                reason: 'The spec is complete and approving starts the build.',
                after: 'Once you press Approve story #5, automation starts the build run.',
              }),
            },
          ],
        }
      },
    })
    const card = {
      key: 'story:acme/app#5',
      presentation: {
        section: 'needs-you',
        decision: { question: read.question, why: read.why, options: [], recommendationRead: read },
      },
    } as unknown as Pick<Row, 'key' | 'presentation'>

    service.sync([card])
    await service.settled()

    expect(calls).toHaveLength(1)
    expect(JSON.stringify(calls[0])).toContain('Approve story #5')
    expect(service.get(read)).toEqual({
      reason: 'The spec is complete and approving starts the build.',
      after: 'Once you press Approve story #5, automation starts the build run.',
    })
  })
})
