// reqts/parallel-attempts.md, "State machine" (docketship#4213): a budget refusal on a story with a `running` attempt group stores `abandoned` with reason `budget` on the attempts'
// launch records, and the story parks as reqts/story-budget.md describes. A real hub with fake agents over the WebSocket agent link and a fake `gh`. No test spawns `gh` or reaches T3.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorPr } from '../../../src/github-mirror/types.js'
import { LOG_FROM_START } from '../../../src/state/state-store.js'
import { auth, iso, keyOf, rig, stopRigs, threadOf, verb, type Rig } from '../../helpers/hub-rig.js'

vi.setConfig({ testTimeout: 30_000 })
afterEach(stopRigs)

const REPO = 'acme/app'
const STORY = keyOf(7)
const MODELS = [
  { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' },
  { instanceId: 'claudeAgent', model: 'claude-opus-5-5' },
  { instanceId: 'claudeAgent_example-org', model: 'claude-sonnet-5-5' },
]
const PRS = [41, 42, 43]
/** The default turn budget (reqts/story-budget.md). */
const TURNS = 50

interface LaunchRow { threadId: string; subjectKey: string; args?: { attempt?: { branch: string; abandoned?: { at: string; reason: string } } } }
const launchRows = async (r: Rig): Promise<LaunchRow[]> => (Object.values(await r.ledger.getAllRecords('launch')) as LaunchRow[]).sort((a, b) => (a.subjectKey < b.subjectKey ? -1 : 1))
const decisions = async (r: Rig) => (await launchRows(r)).map((l) => l.args?.attempt?.abandoned)

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean): Promise<T> {
  let value = await read()
  for (let attempt = 0; attempt < 150 && !done(value); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    value = await read()
  }
  return value
}

interface RowView {
  attempts?: Array<{ work: { kind: string }; pr: string | null }>
  presentation: { label: string }
}
const rowOf = async (r: Rig): Promise<RowView> => (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(STORY)}`, { headers: auth })).json()) as RowView

function fakeGh() {
  const calls: string[][] = []
  return {
    calls,
    parkLabels: (): number => calls.filter((c) => c.join(' ').includes(`repos/${REPO}/issues/7/labels`)).length,
    parkComments: (): string[] => calls.filter((c) => c.join(' ').includes(`repos/${REPO}/issues/7/comments`)).map((c) => c.join(' ')),
    async run(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
      calls.push([...args])
      return { stdout: '{"body":""}', stderr: '' }
    },
  }
}

const RUNNING = { status: 'running' as const, ordinal: 1, requestedAt: iso('2026-11-06T11:59:30Z'), runId: 'run-1' }
const COMPLETED = { ...RUNNING, status: 'completed' as const }

/** The agent's three attempt threads, each with `run`. */
function pushAttempts(r: Rig, rows: LaunchRow[], run: typeof RUNNING | typeof COMPLETED): void {
  r.machines.beta!.push(rows.map((l, i) => threadOf(7, 'p-beta', { threadId: l.threadId, title: `Work story 7 (attempt ${i + 1} of 3)`, branch: l.args!.attempt!.branch, runs: [run], messages: [] })))
}

/** Each attempt opens a green PR. */
async function openPrs(r: Rig, rows: LaunchRow[]): Promise<void> {
  const pr = (number: number, headRef: string): MirrorPr => ({ number, title: `feat: ${number}`, state: 'open', draft: false, baseRef: 'develop', headRef, headSha: String(number % 10).repeat(40), updatedAt: '2026-11-06T11:59:00Z', labels: [], checks: 'success', body: 'Refs #7', ext: { url: `https://github.com/${REPO}/pull/${number}`, mergeable: 'MERGEABLE', closingIssues: [], body: 'Refs #7', reviewDecision: null, files: [], filesTruncated: false } })
  const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(r.raw, 'hub:') })
  await mirror.savePrs(REPO, PRS.map((n, i) => pr(n, rows[i]!.args!.attempt!.branch)), PRS, [])
  await mirror.appendChange({ repo: REPO, kind: 'prs', numbers: PRS, removed: [] })
}

async function startedGroup(): Promise<{ r: Rig; gh: ReturnType<typeof fakeGh>; rows: LaunchRow[] }> {
  const gh = fakeGh()
  const r = await rig({ gh })
  expect((await verb(r, 7, 'start-attempts', { models: MODELS })).status).toBe(202)
  const rows = await until(() => launchRows(r), (l) => l.length >= 3)
  return { r, gh, rows }
}

/** The attempts' Stop hooks post turns until the story's turn budget refuses one. */
async function spendTurns(r: Rig): Promise<{ stop: boolean }> {
  let answer: { stop: boolean } = { stop: false }
  for (let n = 0; n < TURNS; n += 1) {
    answer = (await (await fetch(`${r.hub.url}/api/limits/budget:turn`, { method: 'POST', headers: auth, body: JSON.stringify({ story: `${REPO}#7` }) })).json()) as { stop: boolean }
  }
  return answer
}

const parkEntries = async (r: Rig): Promise<number> => (await r.raw.readAfter(`story-budget:${STORY}`, LOG_FROM_START, { count: 200 })).filter((e) => (e.entry as { kind: string }).kind === 'park').length

describe('docketship#4213: a budget stop abandons a running attempt group', () => {
  it('stores abandoned with reason budget, parks the story, and the row reads abandoned after the attempts end with green PRs', async () => {
    const { r, gh, rows } = await startedGroup()
    pushAttempts(r, rows, RUNNING)
    await until(() => rowOf(r), (v) => v.attempts?.every((a) => a.work.kind === 'working') === true)

    expect((await spendTurns(r)).stop).toBe(true)

    const stored = await until(() => decisions(r), (d) => d.every((one) => one !== undefined))
    expect(stored).toEqual([1, 2, 3].map(() => ({ at: iso('2026-11-06T12:00:00Z'), reason: 'budget' })))
    // The park of reqts/story-budget.md: the comment that names the limit, then the needs-decision label.
    await until(() => parkEntries(r), (n) => n === 1)
    expect(gh.parkComments()).toHaveLength(1)
    expect(gh.parkComments()[0]).toContain('turn budget ran out (50 of 50 turns)')
    expect(gh.parkLabels()).toBe(1)

    pushAttempts(r, rows, COMPLETED)
    await openPrs(r, rows)
    const row = await until(() => rowOf(r), (v) => v.attempts?.every((a) => a.pr !== null && a.work.kind !== 'working') === true)
    expect(row.attempts?.map((a) => a.pr !== null)).toEqual([true, true, true])
    expect(row.presentation.label).toBe('Attempts abandoned')
    expect(gh.calls.filter((c) => c[0] === 'pr' && c[1] === 'close')).toEqual([])
  })

  it('leaves a comparing group comparing: the story parks and no decision is stored', async () => {
    const { r, gh, rows } = await startedGroup()
    pushAttempts(r, rows, COMPLETED)
    await openPrs(r, rows)
    await until(() => rowOf(r), (v) => v.presentation.label === 'Compare 3 attempts')

    expect((await spendTurns(r)).stop).toBe(true)

    await until(() => parkEntries(r), (n) => n === 1)
    expect(gh.parkLabels()).toBe(1)
    expect(await decisions(r)).toEqual([undefined, undefined, undefined])
    expect((await rowOf(r)).presentation.label).toBe('Compare 3 attempts')
  })
})
