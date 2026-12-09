// docketship#3879: every story state declares its owner and its automatic exit beside STORY_STATES.
import { describe, expect, it } from 'vitest'
import { STORY_STATE_EXITS, STORY_STATES } from '../../../packages/core/src/index.ts'

const OWNERS = new Set(['hub', 'thread', 'owner', 'person'])

describe('STORY_STATE_EXITS', () => {
  it('declares exactly the states of STORY_STATES', () => {
    expect(Object.keys(STORY_STATE_EXITS).sort()).toEqual([...STORY_STATES].sort())
  })

  for (const state of STORY_STATES) {
    it(`${state} names an owner (hub, thread, owner or person) and an exit (a rule name, or none)`, () => {
      const entry = STORY_STATE_EXITS[state] as { owner?: string; exit?: string } | undefined
      expect(OWNERS.has(entry?.owner ?? ''), `${state} owner`).toBe(true)
      expect(typeof entry?.exit === 'string' && entry.exit.trim() !== '', `${state} exit`).toBe(true)
    })
  }
})
