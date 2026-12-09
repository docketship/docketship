import { describe, expect, it } from 'vitest'
import { readPrChecks } from '../../../packages/hub/src/github-read/pr-state.js'
import { fakeGitHub } from '../../helpers/fakes/github.js'

describe('fresh PR checks (#980)', () => {
  const pr = { repo: 'o/r', number: 5 }
  const page = (nodes: unknown[], hasNextPage = false, endCursor: string | null = null) => JSON.stringify({ data: { repository: { pullRequest: { headRefOid: 'sha', mergeable: 'MERGEABLE', commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage, endCursor } } } } }] } } } } })
  const read = (nodes: unknown[]) => readPrChecks(fakeGitHub({ run: async () => page(nodes) }), pr)
  it('uses the latest completion and reports failure', async () => {
    expect(await read([
      { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-10-01T10:00:00Z' },
      { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE', completedAt: '2026-10-01T10:10:00Z' },
    ])).toEqual({ headSha: 'sha', checks: 'failure', mergeable: 'MERGEABLE', completedAt: '2026-10-01T10:10:00.000Z' })
  })
  it('counts only the newest run of a re-run check (#1927)', async () => {
    const failed = { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-10-01T10:00:00Z', completedAt: '2026-10-01T10:05:00Z' }
    const passed = { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-10-01T11:00:00Z', completedAt: '2026-10-01T11:05:00Z' }
    expect(await read([failed, passed])).toMatchObject({ checks: 'success', completedAt: '2026-10-01T11:05:00.000Z' })
    const failedLater = { ...failed, startedAt: '2026-10-01T12:00:00Z', completedAt: '2026-10-01T12:05:00Z' }
    expect((await read([passed, failedLater])).checks).toBe('failure')
    const status = (state: string, createdAt: string) => ({ __typename: 'StatusContext', context: 'ci/legacy', state, createdAt })
    expect((await read([status('FAILURE', '2026-10-01T10:00:00Z'), status('SUCCESS', '2026-10-01T11:00:00Z')])).checks).toBe('success')
    expect((await read([status('SUCCESS', '2026-10-01T10:00:00Z'), status('FAILURE', '2026-10-01T11:00:00Z')])).checks).toBe('failure')
  })
  it('does not treat a running or undated check as completed', async () => {
    expect((await read([{ __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: null, completedAt: null }])).completedAt).toBeNull()
    expect((await read([{ __typename: 'StatusContext', state: 'SUCCESS' }])).completedAt).toBeNull()
    expect((await read([])).checks).toBe('none')
  })
  it('reads every page and notices a running check on the next page', async () => {
    let n = 0
    const result = await readPrChecks(fakeGitHub({ run: async () => ++n === 1
      ? page([{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-10-01T10:00:00Z' }], true, 'cursor')
      : page([{ __typename: 'CheckRun', status: 'IN_PROGRESS' }]) }), pr)
    expect(result.checks).toBe('pending')
    expect(n).toBe(2)
  })
  // docketship#4563: the fresh read of the stale-checks recovery counts only the repo's `checks.ready` contexts.
  describe('under check tiers (#4563)', () => {
    const run = (name: string, conclusion: string, completedAt: string) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion, startedAt: '2026-10-01T09:00:00Z', completedAt })
    const tiers = { ready: ['typecheck', 'lint'], batch: ['integration'] }
    const readTiered = (nodes: unknown[], t: { ready?: string[]; batch?: string[] } = tiers) => readPrChecks(fakeGitHub({ run: async () => page(nodes) }), pr, t)

    it('reads success when the ready contexts pass although a batch context fails', async () => {
      const nodes = [run('typecheck', 'SUCCESS', '2026-10-01T10:00:00Z'), run('lint', 'SUCCESS', '2026-10-01T10:01:00Z'), run('integration', 'FAILURE', '2026-10-01T10:30:00Z')]
      expect(await readTiered(nodes)).toEqual({ headSha: 'sha', checks: 'success', mergeable: 'MERGEABLE', completedAt: '2026-10-01T10:01:00.000Z' })
    })

    it('reads failure when a ready context fails, and pending when a ready context has not reported or still runs', async () => {
      expect((await readTiered([run('typecheck', 'FAILURE', '2026-10-01T10:00:00Z'), run('lint', 'SUCCESS', '2026-10-01T10:01:00Z')])).checks).toBe('failure')
      expect((await readTiered([run('typecheck', 'SUCCESS', '2026-10-01T10:00:00Z')])).checks).toBe('pending')
      expect((await readTiered([run('typecheck', 'SUCCESS', '2026-10-01T10:00:00Z'), { __typename: 'CheckRun', name: 'lint', status: 'IN_PROGRESS', conclusion: null, completedAt: null }])).checks).toBe('pending')
    })

    it('reads the whole rollup for a repo with no ready tier', async () => {
      const nodes = [run('typecheck', 'SUCCESS', '2026-10-01T10:00:00Z'), run('integration', 'FAILURE', '2026-10-01T10:30:00Z')]
      expect((await readTiered(nodes, {})).checks).toBe('failure')
      expect((await readTiered(nodes, { batch: ['integration'] })).checks).toBe('failure')
      expect((await readTiered([], tiers)).checks).toBe('none')
    })
  })
})
