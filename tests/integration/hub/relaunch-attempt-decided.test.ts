// docketship#4724, reqts/parallel-attempts.md: `POST /api/rows/{story}:relaunch-attempt` starts nothing for an attempt whose group is `kept` or stored as `abandoned`: the owner or the budget already decided
// what happens to the group's attempts, and a relaunch would run a discarded attempt and spend a story launch. A real hub with fake agents over the WebSocket agent link and a fake `gh`. No test spawns `gh` or reaches T3.
import { issueUpdatedAt } from '../../helpers/fakes/concurrent-issue.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorPr } from '../../../src/github-mirror/types.js'
import { auth, iso, keyOf, rig, stopRigs, threadOf, verb, type Rig, type Sent } from '../../helpers/hub-rig.js'

vi.setConfig({ testTimeout: 30_000 })
afterEach(stopRigs)

const REPO = 'acme/app'
const STORY = keyOf(7)
const MODELS = [
  { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' },
  { instanceId: 'claudeAgent', model: 'claude-opus-5-5' },
]
const QUOTA = 'Claude API rate limit reached. Try again later.'
const TURNS = 50

interface LaunchRow { threadId: string; subjectKey: string; createdAt: string; args?: { attempt?: { branch: string } } }
const launchRows = async (r: Rig): Promise<LaunchRow[]> => (Object.values(await r.ledger.getAllRecords('launch')) as LaunchRow[]).sort((a, b) => (a.subjectKey < b.subjectKey ? -1 : 1))
const sentLaunches = (r: Rig): Sent[] => Object.values(r.machines).flatMap((m) => m.launches)

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean): Promise<T> {
  let value = await read()
  for (let attempt = 0; attempt < 150 && !done(value); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    value = await read()
  }
  return value
}

interface RowView { attempts?: Array<{ index: number; work: { kind: string }; kept?: true; abandoned?: true }>; presentation: { label: string } }
const rowOf = async (r: Rig): Promise<RowView> => (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(STORY)}`, { headers: auth })).json()) as RowView

/** A fake `gh` for the keep (a PR view, close and body PATCH on PR 42) and the budget park (every other call answers an empty body). */
const fakeGh = () => ({
  async run(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
    if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: 'a'.repeat(40), baseRefName: 'develop', closingIssuesReferences: [], body: 'Refs #7' }), stderr: '' }
    return { stdout: JSON.stringify({ body: '', state: 'open', updated_at: issueUpdatedAt('', 'open') }), stderr: '' }
  },
})

const failedRun = { status: 'failed' as const, ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: null, error: QUOTA }
const runningRun = { status: 'running' as const, ordinal: 1, requestedAt: iso('2026-11-06T11:59:30Z'), runId: 'run-1' }
const completedRun = { ...runningRun, status: 'completed' as const }

async function startedGroup(): Promise<{ r: Rig; rows: LaunchRow[] }> {
  const r = await rig({ gh: fakeGh() })
  expect((await verb(r, 7, 'start-attempts', { models: MODELS })).status).toBe(202)
  const rows = await until(() => launchRows(r), (l) => l.length >= 2)
  expect(rows).toHaveLength(2)
  return { r, rows }
}

const pushAttempts = (r: Rig, rows: LaunchRow[], runs: Array<typeof failedRun | typeof runningRun | typeof completedRun>): void => {
  r.machines.beta!.push(rows.map((l, i) => threadOf(7, 'p-beta', { threadId: l.threadId, title: `Work story 7 (attempt ${i + 1} of 2)`, branch: l.args!.attempt!.branch, runs: [runs[i]!], messages: [] })))
}

async function openPr(r: Rig, row: LaunchRow): Promise<void> {
  const pr: MirrorPr = { number: 42, title: 'feat: 42', state: 'open', draft: false, baseRef: 'develop', headRef: row.args!.attempt!.branch, headSha: '2'.repeat(40), updatedAt: '2026-11-06T11:59:00Z', labels: [], checks: 'success', body: 'Refs #7', ext: { url: `https://github.com/${REPO}/pull/42`, mergeable: 'MERGEABLE', closingIssues: [], body: 'Refs #7', reviewDecision: null, files: [], filesTruncated: false } }
  const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(r.raw, 'hub:') })
  await mirror.savePrs(REPO, [pr], [42], [])
  await mirror.appendChange({ repo: REPO, kind: 'prs', numbers: [42], removed: [] })
}

describe('docketship#4724: relaunch-attempt in a decided group', () => {
  it('answers 409 and launches nothing for an attempt that ended on quota after the owner kept attempt 2', async () => {
    const { r, rows } = await startedGroup()
    pushAttempts(r, rows, [failedRun, completedRun])
    await openPr(r, rows[1]!)
    await until(() => rowOf(r), (v) => v.presentation.label.startsWith('Compare'))
    const kept = await verb(r, 7, 'keep-attempt', { index: 2 })
    expect(kept.status, await kept.clone().text()).toBe(200)
    const row = await until(() => rowOf(r), (v) => v.attempts?.some((a) => a.kept === true) === true)
    expect(row.attempts?.[0]?.work.kind).toBe('ended')

    const res = await verb(r, 7, 'relaunch-attempt', { index: 1 })

    expect(res.status, await res.clone().text()).toBe(409)
    expect(((await res.json()) as { message: string }).message).toContain('kept')
    expect(sentLaunches(r)).toHaveLength(2)
  })

  it('answers 409 and launches nothing for an attempt that ended on quota in a group a budget stop stored as abandoned', async () => {
    const { r, rows } = await startedGroup()
    pushAttempts(r, rows, [runningRun, runningRun])
    await until(() => rowOf(r), (v) => v.attempts?.every((a) => a.work.kind === 'working') === true)
    for (let n = 0; n < TURNS; n += 1) await fetch(`${r.hub.url}/api/limits/budget:turn`, { method: 'POST', headers: auth, body: JSON.stringify({ story: `${REPO}#7` }) })
    await until(() => rowOf(r), (v) => v.attempts?.every((a) => a.abandoned === true) === true)
    pushAttempts(r, rows, [failedRun, completedRun])
    const row = await until(() => rowOf(r), (v) => v.attempts?.[0]?.work.kind === 'ended')
    expect(row.presentation.label).toBe('Attempts abandoned')

    const res = await verb(r, 7, 'relaunch-attempt', { index: 1 })

    expect(res.status, await res.clone().text()).toBe(409)
    expect(((await res.json()) as { message: string }).message).toContain('abandoned')
    expect(sentLaunches(r)).toHaveLength(2)
  })
})
