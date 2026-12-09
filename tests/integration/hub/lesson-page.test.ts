// docketship#4076 (reqts/lessons.md § The story row and a Lessons page show what each lesson did): the reads and writes of the Lessons page, run by the page's own client against the served hub over HTTP.
// Accept moves `proposed` to `active` and nothing else; Retire moves `active` to `retired`. A temp SQLite store; no test spawns `gh` or reaches T3.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { createLessonsApi } from '../../../src/page/lessons-api.js'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import type { LessonStoredState } from '../../../src/ports/lesson-store.ts'
import { REPO, rig, stopRigs, type Rig } from '../../helpers/hub-rig.js'
import { tmpDir } from '../../helpers/tmp.ts'

vi.setConfig({ testTimeout: 30_000 })

afterEach(async () => {
  await stopRigs()
})

const NOW = Date.parse('2026-11-06T12:00:00.000Z')
const openStore = (): HubStore => openHubStore({ path: join(tmpDir('lesson-page-'), 'hub.db') })
const add = (store: HubStore, title: string, state: LessonStoredState, repo = REPO): string => store.lessons.add({ title, text: `${title}.`, repo, paths: [], source: { thread: 'dk.3712' }, state, now: NOW }).lesson.id

const clientOf = (r: Rig) => createLessonsApi(() => ({ url: r.hub.url, token: 'test-token' }))
const world = async (store: HubStore) => clientOf(await rig({ hubOver: { hubStore: store }, betaThreads: [], venusThreads: [] }))

describe("the Lessons page's reads and writes (docketship#4076)", () => {
  it('lists every lesson of every repo, past one page of the hub', async () => {
    const store = openStore()
    for (let n = 1; n <= 1_002; n += 1) add(store, `Lesson number ${n}`, 'active', n === 1 ? '*' : REPO)

    const lessons = await (await world(store)).list()

    expect(lessons).toHaveLength(1_002)
    expect([lessons[0]?.id, lessons[0]?.repo, lessons[1_001]?.id]).toEqual(['L-1', '*', 'L-1002'])
  })

  it('Accept moves a proposed lesson to active, and a second press changes nothing', async () => {
    const store = openStore()
    const id = add(store, 'Name the failing check', 'proposed')
    const api = await world(store)

    await api.accept(id)
    await api.accept(id)

    expect(store.lessons.get(id)?.state).toBe('active')
  })

  it.each(['superseded', 'retired', 'promoted', 'promoting'] as const)('Accept refuses a %s lesson and leaves it, so a stale page cannot bring it back', async (state) => {
    const store = openStore()
    const id = add(store, 'Cap the retry', state)
    const api = await world(store)

    await expect(api.accept(id)).rejects.toThrow(`${id} is ${state}, so it cannot be accepted`)

    expect(store.lessons.get(id)?.state).toBe(state)
  })

  it('Accept answers 404 for an id the hub does not hold', async () => {
    const api = await world(openStore())

    await expect(api.accept('L-9')).rejects.toThrow('No lesson L-9')
  })

  it('Retire moves an active lesson to retired', async () => {
    const store = openStore()
    const id = add(store, 'Cap the retry', 'active')

    await (await world(store)).retire(id)

    expect(store.lessons.get(id)).toMatchObject({ state: 'retired', retiredWhy: 'owner' })
  })
})
