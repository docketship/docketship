import { describe, expect, it } from 'vitest'
import { pendingStatusOf, readOpenPrs } from '../../src/audit/github-source.js'
import { fakeGitHub, type FakeGitHub } from '../helpers/fakes/github.js'

// docketship#1459: the audit reads a pending rollup's commit statuses the way the picker's PR query does, so both name a status stuck pending.

const status = (context: string, state: string, startedAt?: string) => ({ __typename: 'StatusContext', context, state, ...(startedAt === undefined ? {} : { startedAt }) })
const run = (name: string, state: { status: string; conclusion?: string }) => ({ __typename: 'CheckRun', name, ...state })

describe('pendingStatusOf', () => {
  it('names a pending status and its start when the rollup holds no running check run', () => {
    expect(pendingStatusOf([run('build', { status: 'COMPLETED', conclusion: 'SUCCESS' }), status('moscow-review', 'PENDING', '2026-10-24T01:00:00Z')])).toEqual({ name: 'moscow-review', since: '2026-10-24T01:00:00Z' })
  })

  it('takes the newest start and joins the names when two statuses are pending', () => {
    expect(pendingStatusOf([status('a', 'PENDING', '2026-10-24T01:00:00Z'), status('b', 'PENDING', '2026-10-24T03:00:00Z')])).toEqual({ name: 'a, b', since: '2026-10-24T03:00:00Z' })
  })

  it('reads nothing while a check run is in progress, or for an EXPECTED status or one with no start', () => {
    expect(pendingStatusOf([run('e2e', { status: 'IN_PROGRESS' }), status('moscow-review', 'PENDING', '2026-10-24T01:00:00Z')])).toBeUndefined()
    expect(pendingStatusOf([status('moscow-review', 'EXPECTED', '2026-10-24T01:00:00Z')])).toBeUndefined()
    expect(pendingStatusOf([status('moscow-review', 'PENDING')])).toBeUndefined()
  })
})

describe('readOpenPrs', () => {
  const listed = (rollup: unknown[]) => ({
    number: 7, url: 'u', title: 't', isDraft: false, mergeable: 'MERGEABLE', reviewDecision: '', headRefName: 'story/x', baseRefName: 'develop', headRefOid: 'a',
    labels: [], createdAt: '2026-10-23T00:00:00Z', body: '', statusCheckRollup: rollup,
  })
  const gh = (rollup: unknown[]): FakeGitHub => fakeGitHub({ run: async () => JSON.stringify([listed(rollup)]) })

  it('carries pendingStatus for a PR pending on a commit status alone', async () => {
    const [pr] = await readOpenPrs('o/r', gh([status('moscow-review', 'PENDING', '2026-10-24T01:00:00Z')]))
    expect(pr).toMatchObject({ checks: 'pending', pendingStatus: { name: 'moscow-review', since: '2026-10-24T01:00:00Z' } })
  })

  it('carries none for a PR whose checks are not pending', async () => {
    const [pr] = await readOpenPrs('o/r', fakeGitHub({ run: async (args) => (args[0] === 'pr' && args[1] === 'view' ? JSON.stringify({ files: [], commits: [] }) : JSON.stringify([listed([status('moscow-review', 'SUCCESS', '2026-10-24T01:00:00Z')])])) }))
    expect(pr?.pendingStatus).toBeUndefined()
  })

  // docketship#4334: `gh pr view --json files` stops at 100 paths, so a longer PR reads the rest through the REST files list.
  it('reads every file of a PR with more than 100 changed files and does not mark it truncated', async () => {
    const paths = Array.from({ length: 107 }, (_, i) => `src/f${i}.ts`)
    const calls: string[][] = []
    const g = fakeGitHub({
      run: async (args) => {
        calls.push([...args])
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ files: paths.slice(0, 100).map((path) => ({ path })), commits: [] })
        if (args[0] === 'api') return paths.map((p) => `${p}\n`).join('')
        return JSON.stringify([listed([run('build', { status: 'COMPLETED', conclusion: 'SUCCESS' })])])
      },
    })
    const [pr] = await readOpenPrs('o/r', g)
    expect(pr?.files).toEqual(paths)
    expect(pr?.filesTruncated).toBe(false)
    expect(calls.find((c) => c[0] === 'api')).toEqual(['api', '--paginate', 'repos/o/r/pulls/7/files', '--jq', '.[].filename'])
  })

  it('keeps the first 100 files and marks the PR truncated when the REST list read fails', async () => {
    const paths = Array.from({ length: 100 }, (_, i) => `src/f${i}.ts`)
    const g = fakeGitHub({
      run: async (args) => {
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ files: paths.map((path) => ({ path })), commits: [] })
        if (args[0] === 'api') throw new Error('exit status 1')
        return JSON.stringify([listed([run('build', { status: 'COMPLETED', conclusion: 'SUCCESS' })])])
      },
    })
    const [pr] = await readOpenPrs('o/r', g)
    expect(pr?.files).toEqual(paths)
    expect(pr?.filesTruncated).toBe(true)
  })

  // docketship#4878: `gh pr view --json files` lists a rename by its new path only; REST `pulls/{n}/files` carries `previous_filename`.
  describe('a PR that renames a file', () => {
    const view = JSON.stringify({ files: [{ path: 'docs/Pulumi.dev.yaml', changeType: 'RENAMED' }, { path: 'src/a.ts', changeType: 'MODIFIED' }], commits: [] })
    const green = JSON.stringify([listed([run('build', { status: 'COMPLETED', conclusion: 'SUCCESS' })])])

    it('lists the old path beside the new one, so a hold_paths glob on the old folder matches', async () => {
      const calls: string[][] = []
      const g = fakeGitHub({
        run: async (args) => {
          calls.push([...args])
          if (args[0] === 'pr' && args[1] === 'view') return view
          if (args[0] === 'api') return 'infra/platform/Pulumi.dev.yaml\n'
          return green
        },
      })
      const [pr] = await readOpenPrs('o/r', g)
      expect(pr?.files).toEqual(['docs/Pulumi.dev.yaml', 'src/a.ts', 'infra/platform/Pulumi.dev.yaml'])
      expect(pr?.filesTruncated).toBe(false)
      expect(calls.find((c) => c[0] === 'api')?.slice(0, 3)).toEqual(['api', '--paginate', 'repos/o/r/pulls/7/files'])
    })

    it('marks the PR truncated when the old paths cannot be read', async () => {
      const g = fakeGitHub({
        run: async (args) => {
          if (args[0] === 'pr' && args[1] === 'view') return view
          if (args[0] === 'api') throw new Error('exit status 1')
          return green
        },
      })
      const [pr] = await readOpenPrs('o/r', g)
      expect(pr?.files).toEqual(['docs/Pulumi.dev.yaml', 'src/a.ts'])
      expect(pr?.filesTruncated).toBe(true)
    })

    it('reads no REST list for a PR with no rename', async () => {
      const calls: string[][] = []
      const g = fakeGitHub({
        run: async (args) => {
          calls.push([...args])
          if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ files: [{ path: 'src/a.ts', changeType: 'MODIFIED' }], commits: [] })
          return green
        },
      })
      const [pr] = await readOpenPrs('o/r', g)
      expect(pr?.filesTruncated).toBe(false)
      expect(calls.filter((c) => c[0] === 'api')).toEqual([])
    })
  })

  it('does not mark a PR with exactly 100 changed files truncated', async () => {
    const paths = Array.from({ length: 100 }, (_, i) => `src/f${i}.ts`)
    const g = fakeGitHub({
      run: async (args) => {
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ files: paths.map((path) => ({ path })), commits: [] })
        if (args[0] === 'api') return paths.map((p) => `${p}\n`).join('')
        return JSON.stringify([listed([run('build', { status: 'COMPLETED', conclusion: 'SUCCESS' })])])
      },
    })
    const [pr] = await readOpenPrs('o/r', g)
    expect(pr?.filesTruncated).toBe(false)
  })

  it("marks a PR at GitHub's 3000-file API cap truncated, since the endpoint returns no more", async () => {
    const paths = Array.from({ length: 3000 }, (_, i) => `src/f${i}.ts`)
    const g = fakeGitHub({
      run: async (args) => {
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ files: paths.slice(0, 100).map((path) => ({ path })), commits: [] })
        if (args[0] === 'api') return paths.map((p) => `${p}\n`).join('')
        return JSON.stringify([listed([run('build', { status: 'COMPLETED', conclusion: 'SUCCESS' })])])
      },
    })
    const [pr] = await readOpenPrs('o/r', g)
    expect(pr?.files).toHaveLength(3000)
    expect(pr?.filesTruncated).toBe(true)
  })
})
