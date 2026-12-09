// reqts/parallel-attempts.md, "The Start menu offers Start N attempts" (docketship#4105): `GET /api/rows/{id}/attempt-room` answers how many launches the story's current budget window
// has left, so the page lists "Start N attempts" only for a story with room for 2. It reads the window and opens none. A real hub; no test spawns `gh` or reaches T3.
import { afterEach, describe, expect, it } from 'vitest'
import { createStoryBudget } from '../../../src/budget/story-budget.js'
import { auth, keyOf, rig, stopRigs, type Rig } from '../../helpers/hub-rig.js'

afterEach(stopRigs)

const STORY = keyOf(7)

const budgetOf = (r: Rig) => createStoryBudget({ limits: () => ({ launches: 8, turns: 50, hours: 72 }), store: r.raw, now: () => new Date('2026-11-06T12:00:00.000Z'), park: async () => undefined, holder: 'test', warn: () => undefined })

const room = (r: Rig, key: string = STORY): Promise<Response> => fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}/attempt-room`, { headers: auth })

describe('docketship#4105: GET /api/rows/{id}/attempt-room', () => {
  it('answers the launches the window has left: all 8 for a story with none spent', async () => {
    const r = await rig()
    const res = await room(r)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ launchesLeft: 8 })
  })

  it('subtracts each launch the window holds', async () => {
    const r = await rig()
    for (let i = 0; i < 6; i += 1) await budgetOf(r).recordLaunch(STORY, `earlier-${i}`)
    expect(await (await room(r)).json()).toEqual({ launchesLeft: 2 })
  })

  it('answers 0, not a negative number, once the window is spent', async () => {
    const r = await rig()
    for (let i = 0; i < 9; i += 1) await budgetOf(r).recordLaunch(STORY, `earlier-${i}`)
    expect(await (await room(r)).json()).toEqual({ launchesLeft: 0 })
  })

  it('reads the window and writes nothing: the spend is the same before and after', async () => {
    const r = await rig()
    await budgetOf(r).recordLaunch(STORY, 'earlier-0')
    const before = await budgetOf(r).spend(STORY)
    await room(r)
    expect(await budgetOf(r).spend(STORY)).toEqual(before)
  })

  it('answers 401 with no credentials', async () => {
    const r = await rig()
    const res = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(STORY)}/attempt-room`)
    expect(res.status).toBe(401)
  })

  it('answers 400 for an id that is not a story key', async () => {
    const r = await rig()
    const res = await room(r, 'not a key')
    expect(res.status).toBe(400)
  })
})
