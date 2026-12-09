// #2644: the live feed wakes on a viewer change and on an epic-prefix change. A real hub over a memory state store serves the socket. No hub-store commit, mirror write, agent report or health
// change happens after the socket connects, so the only thing that can wake the feed is the viewer or the prefixes the rows stamp reads. No test spawns `gh` or T3.
import { io, type Socket } from 'socket.io-client'
import { afterEach, describe, expect, it } from 'vitest'
import type { Viewer } from '../../../src/core/addressee.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.ts'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.ts'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { startHubServer } from '../../../packages/hub/src/serve.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'

const TOKEN = 'test-token'
const REPO = 'acme/app'

/** A story under epic #1; its `ladderId` is `<prefix>-<n>` once the repo's develop commit names a prefix for epic #1. */
const story: MirrorIssue = {
  number: 5,
  title: 'Story 5',
  state: 'open',
  stateReason: null,
  body: '## Done when\n- [ ] it works (5)\n',
  url: `https://github.com/${REPO}/issues/5`,
  updatedAt: '2026-11-04T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }],
  comments: [],
  parent: { number: 1, state: 'open', labels: ['epic'] },
}
/** A PR whose checks failed, authored by another human: need `fix`, addressed to its author, so it sits in Needs you for dana-dev and in Waiting for anyone else. */
const redPr: MirrorPr = { number: 40, title: 'feat: red', state: 'open', draft: false, baseRef: 'develop', headRef: 'story/7-red', headSha: 'a'.repeat(40), updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'failure', ext: { url: `https://github.com/${REPO}/pull/40`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: [], filesTruncated: false, author: 'dana-dev', authorIsBot: false } }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
const settle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface RowEvent {
  event: string
  data: { key?: string; ladderId?: string | null; presentation?: { section?: string } }
}

async function startHub(rows: { viewer?: () => Viewer | null; epicPrefixes?: (repo: string) => ReadonlyMap<number, string> | undefined }) {
  const raw = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') })
  await mirror.saveIssues(REPO, [story], [5], [])
  await mirror.savePrs(REPO, [redPr], [40], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, rows })
  cleanups.push(() => hub.stop())
  const socket: Socket = io(hub.url, { auth: { token: TOKEN }, reconnection: false, timeout: 1500, transports: ['websocket'] })
  cleanups.push(() => void socket.disconnect())
  const events: RowEvent[] = []
  for (const name of ['created', 'patched', 'removed']) socket.on(`api/rows ${name}`, (data: RowEvent['data']) => events.push({ event: name, data }))
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject) })
  await settle(200)
  return { events }
}

describe('the live feed wakes on a change of the viewer and of the epic prefixes (#2644)', () => {
  it('publishes the rows a new viewer sees when the viewer changes, with no other write', async () => {
    let viewer: Viewer | null = { login: 'dana-dev', role: 'member' }
    const { events } = await startHub({ viewer: () => viewer })
    await settle(300)
    expect(events).toEqual([])
    viewer = { login: 'example-owner', role: 'maintainer' }
    await expect.poll(() => events.length, { timeout: 5000 }).toBeGreaterThan(0)
    await settle(300)
    expect(events.map((e) => [e.event, e.data.key, e.data.presentation?.section])).toEqual([['patched', `pr:${REPO}#40`, 'waiting']])
  })

  it('publishes the rows an epic prefix changes when the repo gains one, with no other write', async () => {
    let prefixes: ReadonlyMap<number, string> | undefined
    const { events } = await startHub({ epicPrefixes: () => prefixes })
    await settle(300)
    expect(events).toEqual([])
    prefixes = new Map([[1, 'WID']])
    await expect.poll(() => events.length, { timeout: 5000 }).toBeGreaterThan(0)
    await settle(300)
    expect(events.map((e) => [e.event, e.data.key])).toEqual([['patched', `story:${REPO}#5`]])
    expect(events[0]?.data.ladderId).toMatch(/^WID-/)
  })

  it('publishes nothing while the viewer and the prefixes stay as they were', async () => {
    const { events } = await startHub({ viewer: () => ({ login: 'dana-dev', role: 'member' }), epicPrefixes: () => new Map([[1, 'WID']]) })
    await settle(600)
    expect(events).toEqual([])
  })
})
