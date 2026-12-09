import { describe, expect, it } from 'vitest'
import { fakeGitHub } from '../../helpers/fakes/github.js'
import { readRequiredChecks } from '../../../packages/hub/src/github-read/github-reads.js'

describe('required check reads (#981)', () => {
  it('reads every open PR and every page of its contexts, preserving policy and head identity', async () => {
    const run = async (args: readonly string[]) => {
      if (args.some((a) => a.includes('/pulls?'))) return [
        JSON.stringify({ number: 1, sha: 'one' }), JSON.stringify({ number: 2, sha: 'two' }),
      ].join('\n')
      const number = Number(args.find((a) => a.startsWith('number='))!.slice(7))
      const later = args.includes('after=next')
      const nodes = later ? [{ __typename: 'StatusContext', context: 'legacy', state: 'FAILURE', isRequired: false }] : [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', isRequired: true }]
      return JSON.stringify({ data: { repository: { pullRequest: { state: 'OPEN', headRefOid: number === 1 ? 'one' : 'two', commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage: number === 1 && !later, endCursor: later ? null : 'next' } } } } }] } } } } })
    }
    const result = await readRequiredChecks(fakeGitHub({ run }), 'acme/app')
    expect(result).toEqual([
      { number: 1, headSha: 'one', checks: [{ name: 'test', state: 'failure', required: true }, { name: 'legacy', state: 'failure', required: false }] },
      { number: 2, headSha: 'two', checks: [{ name: 'test', state: 'failure', required: true }] },
    ])
  })

  it.each(['CANCELLED', 'STALE', 'ERROR', 'FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED'])('reads a CheckRun ending %s as failure (#1399)', async (conclusion) => {
    const run = async (args: readonly string[]) => {
      if (args.some((a) => a.includes('/pulls?'))) return JSON.stringify({ number: 1, sha: 'one' })
      const nodes = [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion, isRequired: true }]
      return JSON.stringify({ data: { repository: { pullRequest: { state: 'OPEN', headRefOid: 'one', commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } }] } } } } })
    }
    expect(await readRequiredChecks(fakeGitHub({ run }), 'acme/app')).toEqual([{ number: 1, headSha: 'one', checks: [{ name: 'test', state: 'failure', required: true }] }])
  })

  it('rejects a PR whose head changed while reading', async () => {
    const run = async (args: readonly string[]) => args.some((a) => a.includes('/pulls?'))
      ? JSON.stringify({ number: 1, sha: 'old' })
      : JSON.stringify({ data: { repository: { pullRequest: { state: 'OPEN', headRefOid: 'new', commits: { nodes: [] } } } } })
    await expect(readRequiredChecks(fakeGitHub({ run }), 'acme/app')).rejects.toThrow(/changed/)
  })

  it('rejects a newly opened PR during the check read', async () => {
    let lists = 0
    const run = async (args: readonly string[]) => {
      if (args.some((a) => a.includes('/pulls?'))) return ++lists === 1
        ? JSON.stringify({ number: 1, sha: 'one' })
        : [JSON.stringify({ number: 1, sha: 'one' }), JSON.stringify({ number: 2, sha: 'two' })].join('\n')
      return JSON.stringify({ data: { repository: { pullRequest: { state: 'OPEN', headRefOid: 'one', commits: { nodes: [] } } } } })
    }
    await expect(readRequiredChecks(fakeGitHub({ run }), 'acme/app')).rejects.toThrow(/changed/)
  })

  it('fails closed when GitHub does not provide required-policy facts', async () => {
    const run = async (args: readonly string[]) => args.some((a) => a.includes('/pulls?'))
      ? JSON.stringify({ number: 1, sha: 'one' })
      : JSON.stringify({ data: { repository: { pullRequest: { state: 'OPEN', headRefOid: 'one', commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }], pageInfo: { hasNextPage: false, endCursor: null } } } } }] } } } } })
    await expect(readRequiredChecks(fakeGitHub({ run }), 'acme/app')).rejects.toThrow()
  })
})

describe('required check conclusions (#1573)', () => {
  const readOne = (conclusion: string | null, status = 'COMPLETED') => {
    const run = async (args: readonly string[]) => args.some((a) => a.includes('/pulls?'))
      ? JSON.stringify({ number: 1, sha: 'one' })
      : JSON.stringify({ data: { repository: { pullRequest: { state: 'OPEN', headRefOid: 'one', commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', status, conclusion, isRequired: true }], pageInfo: { hasNextPage: false, endCursor: null } } } } }] } } } } })
    return readRequiredChecks(fakeGitHub({ run }), 'acme/app').then((prs) => prs[0]!.checks[0]!.state)
  }

  it.each(['SUCCESS', 'SKIPPED', 'NEUTRAL'])('reads a CheckRun ending %s as success', async (conclusion) => {
    expect(await readOne(conclusion)).toBe('success')
  })

  it.each(['FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'])('reads a CheckRun ending %s as failure', async (conclusion) => {
    expect(await readOne(conclusion)).toBe('failure')
  })

  it('reads an unfinished CheckRun as pending', async () => {
    expect(await readOne(null, 'IN_PROGRESS')).toBe('pending')
    expect(await readOne('SKIPPED', 'IN_PROGRESS')).toBe('pending')
  })
})

describe('required check reads of a re-run check (#1927)', () => {
  const readNodes = (nodes: unknown[]) => {
    const run = async (args: readonly string[]) => args.some((a) => a.includes('/pulls?'))
      ? JSON.stringify({ number: 1, sha: 'one' })
      : JSON.stringify({ data: { repository: { pullRequest: { state: 'OPEN', headRefOid: 'one', commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } }] } } } } })
    return readRequiredChecks(fakeGitHub({ run }), 'acme/app').then((prs) => prs[0]!.checks)
  }
  const failed = { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-11-01T10:00:00Z', completedAt: '2026-11-01T10:05:00Z', isRequired: true }
  const passed = { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-11-01T11:00:00Z', completedAt: '2026-11-01T11:05:00Z', isRequired: true }

  it('reports success when a FAILURE run is followed by a later SUCCESS run, and failure for the reverse', async () => {
    expect(await readNodes([failed, passed])).toEqual([{ name: 'test', state: 'success', required: true }])
    const failedLater = { ...failed, startedAt: '2026-11-01T12:00:00Z', completedAt: '2026-11-01T12:05:00Z' }
    expect(await readNodes([passed, failedLater])).toEqual([{ name: 'test', state: 'failure', required: true }])
  })

  it('collapses a StatusContext by createdAt', async () => {
    const status = (state: string, createdAt: string) => ({ __typename: 'StatusContext', context: 'ci/legacy', state, createdAt, isRequired: false })
    expect(await readNodes([status('FAILURE', '2026-11-01T10:00:00Z'), status('SUCCESS', '2026-11-01T11:00:00Z')])).toEqual([{ name: 'ci/legacy', state: 'success', required: false }])
  })
})
