// docketship#2337: a started hub with a journal writes an event for a row verb pressed over HTTP. The unit tests in journal-writers.test.ts drive each writer; this one drives the wiring in `startHubServer`.
// The store is in memory; no test reaches Redis, `gh` or T3.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue } from '../../../src/github-mirror/types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { LOG_FROM_START } from '../../../src/state/state-store.js'
import { JournalEventSchema, GLOBAL_STREAM } from '../../../packages/hub/src/journal.ts'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'

const REPO = 'Acme/App'
const KEY = 'story:Acme/App#7'
const issue: MirrorIssue = { number: 7, title: 'Story 7', state: 'open', stateReason: null, body: '## Done when\n- [ ] it works\n', url: 'https://github.com/acme/app/issues/7', updatedAt: '2026-11-04T08:00:00Z', createdAt: '2026-11-01T08:00:00Z', labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }], comments: [] }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function start(over: { journal: boolean }): Promise<{ hub: RunningHub; events: () => Promise<unknown[]> }> {
  const raw = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') })
  await mirror.saveIssues(REPO, [issue], [7], [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  const dir = mkdtempSync(join(tmpdir(), 'journal-serve-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const hub = await startHubServer({ port: 0, token: 't', version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, allowCommands: true, ...(over.journal ? { journalDir: dir } : {}) })
  cleanups.push(() => hub.stop())
  return { hub, events: async () => (await raw.readAfter(`hub:${GLOBAL_STREAM}`, LOG_FROM_START)).map((e) => e.entry) }
}

const snooze = (hub: RunningHub) => fetch(`${hub.url}/api/rows/${encodeURIComponent(KEY)}:snooze`, { method: 'POST', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' }, body: JSON.stringify({ until: '2030-01-01T00:00:00.000Z' }) })

describe('a started hub journals a pressed row verb (docketship#2337)', () => {
  it('writes one verb.snooze event with the press arguments, outcome and duration', async () => {
    const { hub, events } = await start({ journal: true })
    expect((await snooze(hub)).status).toBe(200)
    await vi.waitFor(async () => expect(await events()).toHaveLength(1), { timeout: 2_000 })
    const [entry] = await events()
    const event = JournalEventSchema.parse(entry)
    expect(event).toMatchObject({ kind: 'verb.snooze', source: 'verb', subject: KEY, threadId: KEY, outcome: 'accepted', inputs: { actor: 'james', args: { until: '2030-01-01T00:00:00.000Z' } }, output: { httpStatus: 200 } })
    expect(event.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('a hub started without a journal directory answers the same press and writes no event', async () => {
    const { hub, events } = await start({ journal: false })
    expect((await snooze(hub)).status).toBe(200)
    expect(await events()).toEqual([])
  })
})
