// docketship#407 (reqts/audit-scores.md, "Scores"): the nightly review writes four GitHub-sourced scores for each registry repo into the scorecard's day rows.
// A real in-memory hub store and a fake `AuditGitHub` port that answers PR runs, default-branch runs and open items. No test spawns `gh`.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import { auditGitHub, measureAuditScores, type AuditGitHub, type AuditItem, type AuditRun } from '../../../packages/hub/src/audit-scores.ts'

const REPO = 'acme/app'
const NOW = Date.parse('2026-12-30T09:00:00Z')
const TODAY = '2026-12-30'
const DAY_MS = 86_400_000

/** A finished run of `workflow` that started at `startedAt` and took `seconds`. */
const run = (workflow: string, conclusion: string, startedAt: string, seconds: number): AuditRun => ({
  workflow,
  conclusion,
  startedAt,
  endedAt: new Date(Date.parse(startedAt) + seconds * 1000).toISOString(),
})

const item = (number: number, daysIdle: number): AuditItem => ({ number, updatedAt: new Date(NOW - daysIdle * DAY_MS).toISOString() })

interface World {
  prRuns: Record<string, AuditRun[]>
  baseRuns: Record<string, AuditRun[]>
  items: Record<string, AuditItem[]>
  /** Repos whose reads throw. */
  failing: Set<string>
  /** The `since` each runs read was asked for. */
  sinceOf: Date[]
}

const fakePort = (w: World): AuditGitHub => ({
  async prRuns(repo, since) {
    w.sinceOf.push(since)
    if (w.failing.has(repo)) throw new Error('gh: HTTP 502')
    return w.prRuns[repo] ?? []
  },
  async baseRuns(repo) {
    return w.baseRuns[repo] ?? []
  },
  async openItems(repo) {
    return w.items[repo] ?? []
  },
})

const stores: HubStore[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
})

function setup(world: Partial<World> = {}) {
  const store = openHubStore({ path: ':memory:' })
  stores.push(store)
  const w: World = { prRuns: {}, baseRuns: {}, items: {}, failing: new Set(), sinceOf: [], ...world }
  const measure = (repos: string[] = [REPO]) => measureAuditScores({ repos, github: fakePort(w), store: store.scorecard, now: () => new Date(NOW), warn: () => undefined })
  const rows = (repo = REPO) => store.scorecard.audits({ sinceDay: TODAY, repo })
  const row = (metric: string, repo = REPO) => rows(repo).find((r) => r.metric === metric)
  return { w, store, measure, rows, row }
}

describe('audit scores: ci-median', () => {
  it('writes the median wall time of the PR runs of the last 7 days, in milliseconds', async () => {
    const { measure, row, w } = setup({
      prRuns: { [REPO]: [run('tests', 'success', '2026-12-29T10:00:00Z', 600), run('tests', 'success', '2026-12-28T10:00:00Z', 60), run('lint', 'failure', '2026-12-27T10:00:00Z', 120)] },
    })
    await measure()
    expect(row('ci-median')).toEqual({ repo: REPO, day: TODAY, metric: 'ci-median', hits: 0, total: 1, sumMs: 120_000 })
    expect(w.sinceOf).toEqual([new Date(NOW - 7 * DAY_MS)])
  })

  it('takes the mean of the two middle runs when the count is even', async () => {
    const { measure, row } = setup({
      prRuns: { [REPO]: [run('tests', 'success', '2026-12-29T10:00:00Z', 60), run('tests', 'success', '2026-12-29T11:00:00Z', 120), run('tests', 'success', '2026-12-29T12:00:00Z', 180), run('tests', 'success', '2026-12-29T13:00:00Z', 600)] },
    })
    await measure()
    expect(row('ci-median')?.sumMs).toBe(150_000)
  })

  it('leaves out a run older than 7 days and a run that was cancelled or skipped', async () => {
    const { measure, row } = setup({
      prRuns: {
        [REPO]: [
          run('tests', 'success', '2026-12-29T10:00:00Z', 100),
          run('tests', 'success', '2026-12-20T10:00:00Z', 9000),
          run('tests', 'cancelled', '2026-12-29T11:00:00Z', 4000),
          run('docs', 'skipped', '2026-12-29T12:00:00Z', 1),
        ],
      },
    })
    await measure()
    expect(row('ci-median')?.sumMs).toBe(100_000)
  })

  it('writes no ci-median and no ci-unrelated-failure row for a repo with no PR runs in the last 7 days, and still writes its item scores', async () => {
    const { measure, rows } = setup({
      prRuns: { [REPO]: [run('tests', 'success', '2026-12-20T10:00:00Z', 100)] },
      items: { [REPO]: [item(1, 1)] },
    })
    await measure()
    expect(rows().map((r) => r.metric)).toEqual(['idle-items', 'open-items'])
  })
})

describe('audit scores: ci-unrelated-failure', () => {
  it('counts a failed PR run whose check also failed on the default branch the same day, and not one whose check passed there', async () => {
    const { measure, row } = setup({
      prRuns: {
        [REPO]: [
          run('tests', 'failure', '2026-12-29T10:00:00Z', 300),
          run('lint', 'failure', '2026-12-29T10:30:00Z', 60),
          run('tests', 'success', '2026-12-29T14:00:00Z', 300),
          run('lint', 'success', '2026-12-28T14:00:00Z', 60),
        ],
      },
      baseRuns: {
        [REPO]: [run('tests', 'failure', '2026-12-29T08:00:00Z', 300), run('lint', 'success', '2026-12-29T08:00:00Z', 60)],
      },
    })
    await measure()
    expect(row('ci-unrelated-failure')).toEqual({ repo: REPO, day: TODAY, metric: 'ci-unrelated-failure', hits: 1, total: 4, sumMs: 0 })
  })

  it('does not count a failed PR run when the default branch failed the check on another day', async () => {
    const { measure, row } = setup({
      prRuns: { [REPO]: [run('tests', 'failure', '2026-12-29T10:00:00Z', 300)] },
      baseRuns: { [REPO]: [run('tests', 'failure', '2026-12-28T10:00:00Z', 300)] },
    })
    await measure()
    expect(row('ci-unrelated-failure')).toMatchObject({ hits: 0, total: 1 })
  })
})

describe('audit scores: open-items and idle-items', () => {
  it('writes open issues plus open PRs as open-items, and the items idle for 30 days as idle-items', async () => {
    const { measure, row } = setup({ items: { [REPO]: [item(1, 0), item(2, 29), item(3, 31), item(4, 90)] } })
    await measure()
    expect(row('open-items')).toEqual({ repo: REPO, day: TODAY, metric: 'open-items', hits: 0, total: 4, sumMs: 0 })
    expect(row('idle-items')).toEqual({ repo: REPO, day: TODAY, metric: 'idle-items', hits: 2, total: 4, sumMs: 0 })
  })

  it('writes open-items 0 for a repo with nothing open, since a count of nothing is a real value', async () => {
    const { measure, row } = setup()
    await measure()
    expect(row('open-items')).toMatchObject({ total: 0 })
    expect(row('idle-items')).toMatchObject({ hits: 0, total: 0 })
  })
})

describe('audit scores: the nightly run', () => {
  it('replaces the night\'s rows when it runs again, so a rerun never double counts', async () => {
    const { measure, row, w } = setup({ items: { [REPO]: [item(1, 1)] } })
    await measure()
    w.items[REPO] = [item(1, 1), item(2, 1), item(3, 40)]
    await measure()
    expect(row('open-items')?.total).toBe(3)
    expect(row('idle-items')?.hits).toBe(1)
  })

  it('measures every repo, lowercase, and reports the repo whose read failed without stopping the others', async () => {
    const { measure, rows, w } = setup({
      prRuns: { 'acme/bad': [run('tests', 'success', '2026-12-29T10:00:00Z', 60)], [REPO]: [run('tests', 'success', '2026-12-29T10:00:00Z', 60)] },
      items: { [REPO]: [item(1, 1)] },
    })
    w.failing.add('acme/bad')
    const result = await measure(['Acme/Bad', 'Acme/App'])
    expect(result.failed).toEqual(['acme/bad'])
    expect(rows().map((r) => r.metric)).toEqual(['ci-median', 'ci-unrelated-failure', 'idle-items', 'open-items'])
    expect(rows('acme/bad')).toEqual([])
  })

  it('keeps the audit rows out of the agent scorecard reads, which the page, the API and the digest share', async () => {
    const { measure, store } = setup({ items: { [REPO]: [item(1, 1)] }, prRuns: { [REPO]: [run('tests', 'success', '2026-12-29T10:00:00Z', 60)] } })
    await measure()
    expect(store.scorecard.window({ sinceDay: TODAY })).toEqual([])
    expect(store.scorecard.days()).toEqual([])
  })
})

describe('auditGitHub over gh api', () => {
  /** A `gh` that records each call and answers by the endpoint the call names. */
  const fakeGh = () => {
    const calls: string[][] = []
    return {
      calls,
      gh: {
        run: async (args: readonly string[]) => {
          calls.push([...args])
          const line = args.join(' ')
          if (line.includes('--jq .default_branch')) return { stdout: 'develop\n', stderr: '' }
          if (line.includes('actions/runs')) return { stdout: '{"workflow":"tests","conclusion":"failure","startedAt":"2026-12-29T10:00:00Z","endedAt":"2026-12-29T10:05:00Z"}\n', stderr: '' }
          return { stdout: '{"number":7,"updatedAt":"2026-12-01T00:00:00Z"}\n{"number":8,"updatedAt":"2026-12-02T00:00:00Z"}\n', stderr: '' }
        },
      },
    }
  }
  const since = new Date('2026-12-23T09:00:00Z')

  it('reads completed pull_request runs created on or after the day, as finished runs', async () => {
    const { gh, calls } = fakeGh()
    expect(await auditGitHub(gh).prRuns(REPO, since)).toEqual([{ workflow: 'tests', conclusion: 'failure', startedAt: '2026-12-29T10:00:00Z', endedAt: '2026-12-29T10:05:00Z' }])
    expect(calls[0]).toEqual(expect.arrayContaining(['api', '-X', 'GET', '--paginate', 'repos/acme/app/actions/runs', 'status=completed', 'created=>=2026-12-23', 'event=pull_request']))
  })

  it('reads the default branch\'s runs by the branch name the repo reports', async () => {
    const { gh, calls } = fakeGh()
    await auditGitHub(gh).baseRuns(REPO, since)
    expect(calls[0]).toEqual(['api', 'repos/acme/app', '--jq', '.default_branch'])
    expect(calls[1]).toEqual(expect.arrayContaining(['branch=develop']))
  })

  it('reads open issues and PRs from the issues endpoint', async () => {
    const { gh, calls } = fakeGh()
    expect(await auditGitHub(gh).openItems(REPO)).toEqual([{ number: 7, updatedAt: '2026-12-01T00:00:00Z' }, { number: 8, updatedAt: '2026-12-02T00:00:00Z' }])
    expect(calls[0]).toEqual(expect.arrayContaining(['repos/acme/app/issues', 'state=open']))
  })
})
