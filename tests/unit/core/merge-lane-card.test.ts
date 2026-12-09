// docketship#4086 (reqts/merge-batch.md, "The picker shows the merge lane"; mockup reqts/mockups/merge-batch-2026-11-24.html): the lane card's view is folded from batch records, repo policy, PR rows and the
// candidate's check reads. Pure: nothing here reads a clock or a store.
import { describe, expect, it } from 'vitest'
import { batchRecord, type BatchState } from '../../../src/core/batch-state.js'
import { laneViews } from '../../../src/core/merge-lane-card.js'
import type { AutomationRecord, RepoPolicy } from '../../../src/core/model.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'

const REPO = 'acme/app'
const NOW = new Date('2026-11-29T14:00:00.000Z')
const MIN = 60_000
const sha = (n: number): string => String(n).repeat(40).slice(0, 40)
const ref = (n: number) => ({ number: n, headSha: sha(n) })
const POLICY: RepoPolicy = { ...DEFAULT_REPO_POLICY, checks: { batch: ['integration', 'contract', 'e2e'] }, mergeBatch: { max: 4, formWindowMs: 10 * MIN, testTimeoutMs: 45 * MIN } }
const policy = { repos: { [REPO]: POLICY } }
type LaneInputRow = Parameters<typeof laneViews>[0]['rows'][number]

function row(n: number, ops: string[] = ['open-pr', 'merge', 'merge-now', 'mark-reviewed']): LaneInputRow {
  return { key: `pr:${REPO}#${n}`, title: `title of ${n}`, url: `https://github.com/${REPO}/pull/${n}`, actions: ops.map((op) => ({ op })) as LaneInputRow['actions'] }
}
const rows = [row(7), row(8), row(9), row(10)]
const batch = (id: string, state: BatchState, at = '2026-11-29T13:30:00.000Z'): AutomationRecord => batchRecord(REPO, 'develop', id, state, at)

describe('laneViews: a testing batch (docketship#4086)', () => {
  const records = [batch('b-41', { kind: 'testing', prs: [ref(7), ref(8), ref(9)], baseSha: 'base1', branch: 'docketship/batch/b-41', candidateSha: 'cand1', probe: { prefix: 3 }, testBy: '2026-11-29T14:52:00.000Z' })]

  it('returns the PRs, the candidate branch, the deadline and one progress entry per required batch check', () => {
    const [lane] = laneViews({ records, policy, rows, checks: () => [{ name: 'integration', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'contract', status: 'IN_PROGRESS' }], now: NOW })
    expect(lane?.repo).toBe(REPO)
    const view = lane?.batches[0]
    expect(view).toMatchObject({ id: 'b-41', base: 'develop', state: 'testing', branch: 'docketship/batch/b-41', candidateSha: 'cand1', baseSha: 'base1', deadline: '2026-11-29T14:52:00.000Z' })
    expect(view?.prs.map((p) => [p.number, p.title, p.tag])).toEqual([[7, 'title of 7', 'in batch'], [8, 'title of 8', 'in batch'], [9, 'title of 9', 'in batch']])
    expect(view?.checks).toEqual([{ name: 'integration', state: 'passed' }, { name: 'contract', state: 'running' }, { name: 'e2e', state: 'queued' }])
  })

  it('reads every required check as queued while the candidate has no read yet', () => {
    const [lane] = laneViews({ records, policy, rows, checks: () => undefined, now: NOW })
    expect(lane?.batches[0]?.checks.map((c) => c.state)).toEqual(['queued', 'queued', 'queued'])
  })

  it('reads a failed check as failed and a queued run as queued', () => {
    const [lane] = laneViews({ records, policy, rows, checks: () => [{ name: 'integration', status: 'COMPLETED', conclusion: 'FAILURE' }, { name: 'contract', status: 'QUEUED' }], now: NOW })
    expect(lane?.batches[0]?.checks.map((c) => c.state)).toEqual(['failed', 'queued', 'queued'])
  })

  it('gives each PR an actions list from its row, with no merge op (a PR leaves a batch only through the lifecycle)', () => {
    const [lane] = laneViews({ records, policy, rows, checks: () => undefined, now: NOW })
    for (const pr of lane?.batches[0]?.prs ?? []) expect(pr.actions.map((a) => a.op)).toEqual(['open-pr', 'mark-reviewed'])
  })

  it('gives a PR whose row is missing an empty actions list and its number as the title', () => {
    const [lane] = laneViews({ records, policy, rows: [], checks: () => undefined, now: NOW })
    expect(lane?.batches[0]?.prs[0]).toMatchObject({ number: 7, title: '#7', actions: [] })
  })
})

describe('laneViews: a bisecting batch (docketship#4086)', () => {
  const records = [batch('b-40', { kind: 'bisecting', prs: [ref(7), ref(8), ref(9), ref(10)], baseSha: 'base1', greenPrefix: 2, redPrefix: 4, probe: { prefix: 3 }, testBy: '2026-11-29T14:40:00.000Z' }, '2026-11-29T13:58:00.000Z')]

  it('returns the green and red prefixes, the probe, and a step for each', () => {
    const [lane] = laneViews({ records, policy, rows, checks: () => undefined, now: NOW })
    const view = lane?.batches[0]
    expect(view?.state).toBe('bisecting')
    expect(view?.bisect).toMatchObject({ greenPrefix: 2, redPrefix: 4, probe: 3, redAt: '2026-11-29T13:58:00.000Z' })
    expect(view?.bisect?.steps).toEqual([{ label: 'prefix 4: red', kind: 'bad' }, { label: 'prefix 2: green', kind: 'ok' }, { label: 'prefix 3: running', kind: 'now' }])
  })

  it('tags the PRs inside the green prefix as landing, the probe range as suspect, and the rest as not yet probed', () => {
    const [lane] = laneViews({ records, policy, rows, checks: () => undefined, now: NOW })
    expect(lane?.batches[0]?.prs.map((p) => p.tag)).toEqual(['lands (prefix 2 green)', 'lands (prefix 2 green)', 'suspect', 'not probed yet'])
  })

  it('dates the red run by the first bisecting record, not by the newest probe result', () => {
    const narrowed = [
      batch('b-40', { kind: 'bisecting', prs: [ref(7), ref(8), ref(9), ref(10)], baseSha: 'base1', greenPrefix: 0, redPrefix: 4, probe: { prefix: 2 }, testBy: '2026-11-29T14:40:00.000Z' }, '2026-11-29T13:58:00.000Z'),
      batch('b-40', { kind: 'bisecting', prs: [ref(7), ref(8), ref(9), ref(10)], baseSha: 'base1', greenPrefix: 2, redPrefix: 4, probe: { prefix: 3 }, testBy: '2026-11-29T15:20:00.000Z' }, '2026-11-29T14:35:00.000Z'),
    ]
    const [lane] = laneViews({ records: narrowed, policy, rows, checks: () => undefined, now: NOW })
    expect(lane?.batches[0]?.bisect).toMatchObject({ greenPrefix: 2, probe: 3, redAt: '2026-11-29T13:58:00.000Z' })
  })

  // docketship#5244: the probe of prefix 0 is the base alone, run before a bisect blames PR 1.
  it('names the probe of prefix 0 as the base alone, tags PR 1 suspect, and says a red base blames no PR', () => {
    const base = [batch('b-40', { kind: 'bisecting', prs: [ref(7), ref(8)], baseSha: 'base1', greenPrefix: 0, redPrefix: 1, probe: { prefix: 0 }, testBy: '2026-11-29T14:40:00.000Z' })]
    const [lane] = laneViews({ records: base, policy, rows, checks: () => undefined, now: NOW })
    const view = lane?.batches[0]
    expect(view?.bisect?.steps).toEqual([{ label: 'prefix 1: red', kind: 'bad' }, { label: 'the base alone: running', kind: 'now' }])
    expect(view?.prs.map((p) => p.tag)).toEqual(['suspect', 'not probed yet'])
    expect(view?.outcome).toBe('When the base alone reads green, #7 gets a Fix thread with the batch log tail and the PRs after it re-form. When it reads red, no PR is blamed and the PRs merge on their own checks.')
  })

  it('has no green step before the first probe result', () => {
    const first = [batch('b-40', { kind: 'bisecting', prs: [ref(7), ref(8), ref(9), ref(10)], baseSha: 'base1', greenPrefix: 0, redPrefix: 4, probe: { prefix: 2 }, testBy: '2026-11-29T14:40:00.000Z' })]
    const [lane] = laneViews({ records: first, policy, rows, checks: () => undefined, now: NOW })
    expect(lane?.batches[0]?.bisect?.steps).toEqual([{ label: 'prefix 4: red', kind: 'bad' }, { label: 'prefix 2: running', kind: 'now' }])
  })

  it('names the guilty PR once a bisect has blamed one, and tags the PRs before it as landing', () => {
    const blamed = [batch('b-40', { kind: 'landing', prs: [ref(7), ref(8)], baseSha: 'base1', landed: [7], guilty: ref(9) })]
    const [lane] = laneViews({ records: blamed, policy, rows, checks: () => undefined, now: NOW })
    const view = lane?.batches[0]
    expect(view?.guilty).toBe(9)
    expect(view?.prs.map((p) => [p.number, p.tag])).toEqual([[7, 'landed'], [8, 'lands next'], [9, 'guilty: Fix thread']])
  })
})

describe('laneViews: the pause switch (docketship#4086)', () => {
  const pause = (subject: string, reason: string): AutomationRecord => ({ threadId: subject, rule: 'merge-pause', key: null, value: reason, at: '2026-11-29T09:12:00.000Z' })

  it('shows a repo pause with its reason and the instant it began', () => {
    const [lane] = laneViews({ records: [pause(`lane:${REPO}`, 'GitHub Actions outage')], policy, rows, checks: () => undefined, now: NOW })
    expect(lane?.paused).toEqual({ scope: 'repo', reason: 'GitHub Actions outage', at: '2026-11-29T09:12:00.000Z' })
  })

  it('shows the workspace pause on every lane, scoped to the workspace', () => {
    const [lane] = laneViews({ records: [pause('lane:*', 'github outage')], policy, rows, checks: () => undefined, now: NOW })
    expect(lane?.paused).toEqual({ scope: 'workspace', reason: 'github outage', at: '2026-11-29T09:12:00.000Z' })
  })

  it('shows no pause when none is in force', () => {
    const [lane] = laneViews({ records: [], policy, rows, checks: () => undefined, now: NOW })
    expect(lane?.paused).toBeNull()
  })

  it('shows a freeze window now in force', () => {
    const frozen = { repos: { [REPO]: { ...POLICY, mergeFreeze: [{ from: '2026-11-29T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z', reason: 'holiday' }] } } }
    const [lane] = laneViews({ records: [], policy: frozen, rows, checks: () => undefined, now: NOW })
    expect(lane?.frozen).toEqual({ until: '2026-12-01T00:00:00.000Z', reason: 'holiday' })
  })
})

describe('laneViews: which repos get a lane (docketship#4086)', () => {
  it('draws a lane for an opted-in repo with no batch, and none for a repo that does not batch', () => {
    const views = laneViews({ records: [], policy: { repos: { [REPO]: POLICY, 'acme/other': DEFAULT_REPO_POLICY } }, rows, checks: () => undefined, now: NOW })
    expect(views.map((v) => v.repo)).toEqual([REPO])
    expect(views[0]?.batches).toEqual([])
  })

  it('leaves out an ended batch', () => {
    const ended = [batch('b-1', { kind: 'landed', prs: [ref(7)], guilty: null })]
    const [lane] = laneViews({ records: ended, policy, rows, checks: () => undefined, now: NOW })
    expect(lane?.batches).toEqual([])
  })

  it('draws a forming batch as waiting to form, with its form deadline', () => {
    const forming = [batch('b-2', { kind: 'forming', prs: [ref(7)], formedBy: '2026-11-29T14:05:00.000Z' })]
    const [lane] = laneViews({ records: forming, policy, rows, checks: () => undefined, now: NOW })
    expect(lane?.batches[0]).toMatchObject({ state: 'forming', deadline: '2026-11-29T14:05:00.000Z' })
    // The page prints the instant in the viewer's time zone, so the view carries it as an ISO string next to the tag.
    expect(lane?.batches[0]?.prs[0]).toMatchObject({ tag: 'due', tagAt: '2026-11-29T14:05:00.000Z' })
  })

  it('orders the batches as the mockup does: testing, then bisecting, then waiting to form, whatever order they were written in', () => {
    const records = [
      batch('b-2', { kind: 'forming', prs: [ref(10)], formedBy: '2026-11-29T14:05:00.000Z' }, '2026-11-29T13:00:00.000Z'),
      batch('b-40', { kind: 'bisecting', prs: [ref(7), ref(8)], baseSha: 'b', greenPrefix: 0, redPrefix: 2, probe: { prefix: 1 }, testBy: '2026-11-29T14:40:00.000Z' }, '2026-11-29T13:10:00.000Z'),
      batch('b-41', { kind: 'testing', prs: [ref(8), ref(9)], baseSha: 'b', branch: 'docketship/batch/b-41', candidateSha: 'c', probe: { prefix: 2 }, testBy: '2026-11-29T14:52:00.000Z' }, '2026-11-29T13:20:00.000Z'),
    ]
    const [lane] = laneViews({ records, policy, rows, checks: () => undefined, now: NOW })
    expect(lane?.batches.map((b) => b.id)).toEqual(['b-41', 'b-40', 'b-2'])
  })

  it('draws a lane for a repo that has an open batch after its policy stopped batching', () => {
    const open = [batch('b-3', { kind: 'testing', prs: [ref(7), ref(8)], baseSha: 'b', branch: 'docketship/batch/b-3', candidateSha: 'c', probe: { prefix: 2 }, testBy: '2026-11-29T14:52:00.000Z' })]
    const [lane] = laneViews({ records: open, policy: { repos: { [REPO]: DEFAULT_REPO_POLICY } }, rows, checks: () => undefined, now: NOW })
    expect(lane?.repo).toBe(REPO)
    expect(lane?.batches).toHaveLength(1)
  })
})
