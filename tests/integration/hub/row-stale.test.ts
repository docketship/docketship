import { createHubApp, createHubGithub } from '../../../packages/hub/src/index.ts'
import { healRecord } from '../../../src/core/heal.js'
import type { LedgerSnapshot } from '../../../src/core/model.js'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import { noteOf } from '../../../src/page/row-format.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { issue, keyOf, rig as hubRig, stopRigs, verb } from '../../helpers/hub-rig.js'
import type { Server } from 'node:http'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

afterEach(stopRigs)

// ===== row-stale-admission.test.ts =====
{
// Ported from events-routes.test.ts (INBOX-5 and Unblock, #2273): admission on a launch verb reads the row's own state. A story that went stale from ready stays startable;
// one that went stale from a question or a blocker is refused; Answer takes a stale question row; Unblock takes a held story and refuses a ready one.
// The hub rig clock is 2026-11-06, so a story filed 2026-09-01 is past the 3-day stale limit.

const STALE = '2026-09-01T00:00:00Z'
const QUESTIONS = '## Done when\n- [ ] it works\n\n## Questions for James\n\n- Which database should it use?\n'
interface StoryInput { number: number; labels?: string[]; body?: string; createdAt?: string; blockedBy?: NonNullable<ReturnType<typeof issue>['blockedBy']> }
const rig = (input: StoryInput) => hubRig({
  issues: [issue(input.number, {
    body: input.body ?? `## Done when\n- [ ] it works (${input.number})\n\n## Won't\n- Anything else.\n`, createdAt: input.createdAt ?? '2026-11-05T08:00:00Z',
    ...(input.labels === undefined ? {} : { labels: input.labels.map((name) => ({ name, color: '0e8a16' })) }), ...(input.blockedBy === undefined ? {} : { blockedBy: input.blockedBy }),
  })],
  machines: [{ id: 'beta', environmentId: 'env-beta', threads: [] }], epic: false,
})
const kinds = (r: Awaited<ReturnType<typeof rig>>): Array<string | undefined> => (r.machines.beta?.launches ?? []).map((l) => l.launch?.kind)

describe('launch admission on a stale row (INBOX-5, #2273)', () => {
  it('Start accepts a row that went stale from ready and launches it', async () => {
    const r = await rig({ number: 8, createdAt: STALE })
    const res = await verb(r, 8, 'start')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: keyOf(8) })
    expect(r.machines.beta?.launches).toHaveLength(1)
  })

  it('Start answers 409 and launches nothing for a stale row with a question', async () => {
    const r = await rig({ number: 8, createdAt: STALE, body: QUESTIONS })
    expect((await verb(r, 8, 'start')).status).toBe(409)
    expect(r.machines.beta?.launches).toEqual([])
  })

  it('Start answers 409 and launches nothing for a stale row with an open blocker, and for a fresh one', async () => {
    const blocked = [{ number: 2, state: 'open' as const }]
    for (const createdAt of [STALE, '2026-11-05T08:00:00Z']) {
      const r = await rig({ number: 8, createdAt, blockedBy: blocked })
      expect((await verb(r, 8, 'start')).status).toBe(409)
      expect(r.machines.beta?.launches).toEqual([])
      await stopRigs()
    }
  })

  it('Answer accepts a row that went stale from a question and launches an answer thread', async () => {
    const r = await rig({ number: 8, createdAt: STALE, body: QUESTIONS })
    const res = await verb(r, 8, 'answer')
    expect(res.status).toBe(200)
    expect(kinds(r)).toEqual(['answer'])
  })
})

describe('Unblock admission (#2273)', () => {
  it('accepts a held story and refuses a ready one', async () => {
    const held = await rig({ number: 8, labels: ['story', 'approved', 'on-hold'] })
    expect((await verb(held, 8, 'unblock')).status).toBe(200)
    expect(kinds(held)).toEqual(['unblock'])
    const ready = await rig({ number: 8 })
    expect((await verb(ready, 8, 'unblock')).status).toBe(409)
    expect(ready.machines.beta?.launches).toEqual([])
  })
})
}

// ===== row-stale-note.test.ts =====
{
// docketship#2610: an issue the hub marked with a `heal:issue-stale` record shows "possibly done or obsolete: PR #N" as `staleNote` on its row, over `GET /api/rows`. Other rows carry none.

const TOKEN = 'test-token'
const REPO = 'acme/app'
const NOW = new Date('2026-11-09T12:00:00.000Z')
const auth = { Authorization: `Bearer ${TOKEN}` }
const story = (number: number): MirrorIssue => ({ number, title: `Story ${number}`, state: 'open', stateReason: null, body: `About ${number}.\n\n## Done when\n- [ ] it works (${number})\n`, url: `https://github.com/${REPO}/issues/${number}`, updatedAt: '2026-11-04T08:00:00Z', createdAt: '2026-11-01T08:00:00Z', labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }], comments: [] })
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

async function rows(): Promise<PageRow[]> {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  await mirror.saveIssues(REPO, [story(7), story(8)], [7, 8], [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, META)
  const github = createHubGithub({ store: state, repos: [REPO] })
  const ledger: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation: [healRecord({ subject: `story:${REPO}#8`, invariant: 'issue-stale', cause: 'PR #2688', at: '2026-11-09T10:00:00.000Z' })] }
  const app = createHubApp({ token: TOKEN, version: '1', github, rows: { now: () => NOW, ledger: () => ledger } })
  const { server, base } = await listenHub(app)
  servers.push(server)
  const res = await fetch(`${base}/api/rows?$limit=100`, { headers: auth })
  expect(res.status).toBe(200)
  return ((await res.json()) as { data: PageRow[] }).data
}

describe('staleNote on a row', () => {
  it('names the merged PR on the marked issue and leaves other rows without one', async () => {
    const all = await rows()
    const marked = all.find((row) => row.key === `story:${REPO}#8`)
    const other = all.find((row) => row.key === `story:${REPO}#7`)
    expect(marked?.staleNote).toBe('possibly done or obsolete: PR #2688')
    expect(other).toBeDefined()
    expect(other?.staleNote ?? null).toBeNull()
  })

  it('carries decided {by, state} and rowKind on a story row (STL-14)', async () => {
    const row = (await rows()).find((r) => r.key === `story:${REPO}#7`) as PageRow & { decided?: { by: string; state: string }; rowKind?: string }
    expect(typeof row.decided?.by).toBe('string')
    expect(typeof row.decided?.state).toBe('string')
    expect(row.rowKind).toBe('story')
  })

  it('appears in the row note line the page prints', async () => {
    const marked = (await rows()).find((row) => row.key === `story:${REPO}#8`) as PageRow
    expect(noteOf(marked)).toContain('possibly done or obsolete: PR #2688')
  })
})
}
