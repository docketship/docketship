// docketship#4086 (reqts/merge-batch.md, "The picker shows the merge lane"): `GET /api/merge-lane` answers one lane per repo that batches, with the batch in testing (PRs, candidate branch, check progress,
// deadline), a batch bisecting (green and red prefixes), the pause switch, and the actions each batch PR offers. The pause switch is the existing `POST /api/merge-lane:pause`.
import { afterEach, describe, expect, it } from 'vitest'
import { batchRecord, type BatchState } from '../../../src/core/batch-state.ts'
import type { AutomationRecord, LedgerSnapshot } from '../../../src/core/model.ts'
import { createPickerMirrorSource } from '../../../src/github-mirror/adapters/picker-source.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { BATCH_POLICY, greenPr, headOf } from '../../helpers/batch-github-rig.ts'
import { MIN, REPO } from '../../helpers/runtime-fixtures.ts'

const TOKEN = 'test-token'
const NOW = '2026-11-29T14:00:00.000Z'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const POLICY = { ...BATCH_POLICY, checks: { batch: ['integration', 'contract', 'e2e'] }, mergeBatch: { max: 4, formWindowMs: 10 * MIN, testTimeoutMs: 45 * MIN } }
const ref = (n: number) => ({ number: n, headSha: headOf(n) })

const hubs: RunningHub[] = []
afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.stop()
})

/** A hub over a mirror that holds PRs 7 to 10, whose ledger holds `records` and whose repo file turns batching on. */
async function startHub(records: AutomationRecord[]): Promise<RunningHub> {
  const raw = createMemoryStateStore()
  const prs = [7, 8, 9, 10].map((n) => greenPr(n))
  await createPickerMirrorSource({ store: createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') }) }).saveWork(REPO, {
    work: { repo: REPO, defaultBranch: 'develop', branches: [], prs: prs.map((p) => ({ number: p.number, title: p.title, url: p.url, isDraft: false, mergeable: 'MERGEABLE', baseRef: 'develop', headRef: p.headRef, headSha: p.headSha ?? '', labels: [], closingIssues: [], checks: 'success', createdAt: p.createdAt, body: '', reviewDecision: null, files: [], filesTruncated: false })) },
    pullsEtag: null, checkEtags: {},
  })
  const ledger: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation: records }
  const hub = await startHubServer({
    port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, allowCommands: true, now: () => Date.parse(NOW),
    rows: { now: () => new Date(NOW), ledger: () => ledger, policy: () => ({ repos: { [REPO]: POLICY } }) },
  } as Parameters<typeof startHubServer>[0])
  hubs.push(hub)
  return hub
}

const batch = (id: string, state: BatchState, at = '2026-11-29T13:30:00.000Z'): AutomationRecord => batchRecord(REPO, 'develop', id, state, at)
interface Lane { waiting?: number; repo: string; paused: { scope: string; reason: string } | null; checks: string[]; batches: Array<{ id: string; state: string; branch?: string; candidateSha?: string; deadline?: string; checks: Array<{ name: string; state: string }>; bisect?: { greenPrefix: number; redPrefix: number; probe: number }; prs: Array<{ number: number; title: string; tag: string; actions: Array<{ op: string }> }> }> }
const lanes = async (hub: RunningHub): Promise<Lane[]> => ((await (await fetch(`${hub.url}/api/merge-lane`, { headers: auth })).json()) as { lanes: Lane[] }).lanes

describe('GET /api/merge-lane draws the lane card (docketship#4086)', () => {
  it('returns the PRs, candidate branch, check progress and deadline of a testing batch', async () => {
    const hub = await startHub([batch('b-41', { kind: 'testing', prs: [ref(7), ref(8), ref(9)], baseSha: 'base1', branch: 'docketship/batch/b-41', candidateSha: 'cand1', probe: { prefix: 3 }, testBy: '2026-11-29T14:52:00.000Z' })])
    const [lane] = await lanes(hub)
    expect(lane?.repo).toBe(REPO)
    expect(lane?.checks).toEqual(['integration', 'contract', 'e2e'])
    const view = lane?.batches[0]
    expect(view).toMatchObject({ id: 'b-41', state: 'testing', branch: 'docketship/batch/b-41', candidateSha: 'cand1', deadline: '2026-11-29T14:52:00.000Z' })
    expect(view?.prs.map((p) => [p.number, p.tag])).toEqual([[7, 'in batch'], [8, 'in batch'], [9, 'in batch']])
    expect(view?.prs.every((p) => p.title !== '' && p.title !== `#${p.number}`)).toBe(true)
    expect(view?.checks).toEqual([{ name: 'integration', state: 'queued' }, { name: 'contract', state: 'queued' }, { name: 'e2e', state: 'queued' }])
  })

  it('returns the green and red prefixes of a bisecting batch', async () => {
    const hub = await startHub([batch('b-40', { kind: 'bisecting', prs: [ref(7), ref(8), ref(9), ref(10)], baseSha: 'base1', greenPrefix: 2, redPrefix: 4, probe: { prefix: 3 }, testBy: '2026-11-29T14:40:00.000Z' })])
    const [lane] = await lanes(hub)
    expect(lane?.batches[0]?.state).toBe('bisecting')
    expect(lane?.batches[0]?.bisect).toMatchObject({ greenPrefix: 2, redPrefix: 4, probe: 3 })
  })

  it('gives each batch PR an actions list from the server, and none of them is a merge', async () => {
    const hub = await startHub([batch('b-41', { kind: 'testing', prs: [ref(7), ref(8)], baseSha: 'base1', branch: 'docketship/batch/b-41', candidateSha: 'cand1', probe: { prefix: 2 }, testBy: '2026-11-29T14:52:00.000Z' })])
    const prs = (await lanes(hub))[0]?.batches[0]?.prs ?? []
    expect(prs).toHaveLength(2)
    for (const pr of prs) {
      expect(Array.isArray(pr.actions)).toBe(true)
      expect(pr.actions.length).toBeGreaterThan(0)
      expect(pr.actions.map((a) => a.op)).not.toContain('merge')
      expect(pr.actions.map((a) => a.op)).not.toContain('merge-now')
    }
  })

  it('shows the lane paused with the reason after the pause service is posted, and resumed after a resume', async () => {
    const hub = await startHub([])
    expect((await lanes(hub))[0]?.paused).toBeNull()
    const paused = await fetch(`${hub.url}/api/merge-lane:pause`, { method: 'POST', headers: auth, body: JSON.stringify({ repo: REPO, reason: 'GitHub Actions outage' }) })
    expect(paused.status).toBe(200)
    expect(((await paused.json()) as { lanes: Lane[] }).lanes[0]?.paused).toMatchObject({ scope: 'repo', reason: 'GitHub Actions outage' })
    const resumed = await fetch(`${hub.url}/api/merge-lane:resume`, { method: 'POST', headers: auth, body: JSON.stringify({ repo: REPO }) })
    expect(((await resumed.json()) as { lanes: Lane[] }).lanes[0]?.paused).toBeNull()
  })

  it('counts the PRs eligible for the lane that sit outside the current batch as `waiting`', async () => {
    const hub = await startHub([batch('b-41', { kind: 'testing', prs: [ref(7), ref(8)], baseSha: 'base1', branch: 'docketship/batch/b-41', candidateSha: 'cand1', probe: { prefix: 2 }, testBy: '2026-11-29T14:52:00.000Z' })])
    const [lane] = await lanes(hub)
    expect(lane?.waiting).toBe(2)
  })

  it('counts every eligible PR as waiting when the lane holds no batch', async () => {
    const hub = await startHub([])
    expect((await lanes(hub))[0]?.waiting).toBe(4)
  })

  it('keeps the existing switch fields of the answer', async () => {
    const hub = await startHub([])
    const view = (await (await fetch(`${hub.url}/api/merge-lane`, { headers: auth })).json()) as { workspace: unknown; repos: unknown[] }
    expect(view.workspace).toBeNull()
    expect(view.repos).toEqual([])
  })
})
