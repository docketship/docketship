// docketship#2363: `POST /api/limits/budget:turn` on the hub records one turn for a story exactly as the bridge's `POST /api/budget/turn` does, in the shared `story-budget:` log.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LOG_FROM_START } from '../../../src/state/state-store.js'
import { turnRecorderFor } from '../../../src/hooks/goal-stop-cap.js'
import { rig, stopRigs } from '../../helpers/hub-rig.js'

vi.setConfig({ testTimeout: 30_000 })
afterEach(stopRigs)

const TOKEN = 'test-token'
const STORY = 'acme/app#7'
const LOG = `story-budget:story:${STORY.toLowerCase()}`
const post = (base: string, body: unknown, headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` }) =>
  fetch(`${base}/api/limits/budget:turn`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })

interface TurnAnswer { stop: boolean; reason?: string; spend: { launches: number; turns: number; hours: number }; budget: { launches: number; turns: number; hours: number } }

describe('hub POST /api/limits/budget:turn (docketship#2363)', () => {
  it('appends one turn entry to the shared story-budget log and answers the bridge route\'s shape', async () => {
    const r = await rig()
    const res = await post(r.hub.url, { story: STORY })
    expect(res.status, await res.clone().text()).toBeLessThan(300)
    const body = (await res.json()) as TurnAnswer
    expect(body).toMatchObject({ stop: false, spend: { turns: 1, launches: 0 }, budget: { launches: 8, turns: 50, hours: 72 } })
    expect(body.reason).toBeUndefined()
    const entries = await r.raw.readAfter(LOG, LOG_FROM_START, { count: 10 })
    expect(entries.map((e) => (e.entry as { kind: string }).kind)).toEqual(['turn'])
  })

  it('counts each call and answers stop with the budget reason at the turn budget, parking the story once', async () => {
    const runs: string[][] = []
    const r = await rig({ gh: { run: async (args) => { runs.push([...args]); return { stdout: '{"body":""}', stderr: '' } } } })
    let last: TurnAnswer | undefined
    for (let n = 1; n <= 50; n++) last = (await (await post(r.hub.url, { story: STORY })).json()) as TurnAnswer
    expect(last).toMatchObject({ stop: true, spend: { turns: 50 } })
    expect(last?.reason).toContain('turn budget ran out (50 of 50 turns)')
    await vi.waitFor(() => expect(runs.filter((a) => a.join(' ').includes(`repos/acme/app/issues/7/comments`))).toHaveLength(1))
    expect(runs.filter((a) => a.join(' ').includes(`repos/acme/app/issues/7/labels`))).toHaveLength(1)
  })

  it('answers stop: true for the parking turn before the park\'s GitHub writes finish (docketship#4422)', async () => {
    const runs: string[][] = []
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const r = await rig({ gh: { run: async (args) => { runs.push([...args]); await gate; return { stdout: '{"body":""}', stderr: '' } } } })
    for (let n = 1; n < 50; n++) await (await post(r.hub.url, { story: STORY })).json()
    const answer = (await (await post(r.hub.url, { story: STORY })).json()) as TurnAnswer
    expect(answer).toMatchObject({ stop: true, spend: { turns: 50 } })
    expect(answer.reason).toContain('turn budget ran out (50 of 50 turns)')
    expect(runs.some((a) => a.join(' ').includes('/comments'))).toBe(false)
    release()
    await vi.waitFor(() => expect(runs.some((a) => a.join(' ').includes('/labels'))).toBe(true))
    await vi.waitFor(async () => expect((await r.raw.readAfter(LOG, LOG_FROM_START, { count: 100 })).map((e) => (e.entry as { kind: string }).kind)).toContain('park'))
  })

  it('answers 400 for a story that is not owner/repo#N, and writes nothing', async () => {
    const r = await rig()
    for (const body of [{ story: 'story:acme/app#7' }, { story: 'acme/app' }, {}, null]) expect((await post(r.hub.url, body)).status).toBe(400)
    expect(await r.raw.readAfter(LOG, LOG_FROM_START, { count: 10 })).toEqual([])
  })

  it('answers 404 at the old path /api/budget:turn (docketship#96)', async () => {
    const r = await rig()
    const res = await fetch(`${r.hub.url}/api/budget:turn`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ story: STORY }) })
    expect(res.status).toBe(404)
    expect(await r.raw.readAfter(LOG, LOG_FROM_START, { count: 10 })).toEqual([])
  })

  it('answers 401 without the bearer token', async () => {
    const r = await rig()
    expect((await post(r.hub.url, { story: STORY }, {})).status).toBe(401)
  })

  it('answers 403 on a read-only hub and writes nothing', async () => {
    const r = await rig({ allowCommands: false })
    expect((await post(r.hub.url, { story: STORY })).status).toBe(403)
    expect(await r.raw.readAfter(LOG, LOG_FROM_START, { count: 10 })).toEqual([])
  })

  it('records the turn the Stop hook\'s recorder posts, from the hub URL and token in config', async () => {
    const r = await rig()
    const seen: string[] = []
    const record = turnRecorderFor({ hub: { url: r.hub.url, token: TOKEN }, fetcher: (url, init) => { seen.push(url); return fetch(url, init) } })
    const verdict = await record?.({ owner: 'acme', repo: 'app', number: 7 })
    expect(verdict).toEqual({ stop: false })
    expect(seen).toEqual([`${r.hub.url}/api/limits/budget:turn`])
    expect(await r.raw.readAfter(LOG, LOG_FROM_START, { count: 10 })).toHaveLength(1)
  })
})
