// docketship#46: GitHub left docketship/docketship#42's `leak-scan` check run at `status: IN_PROGRESS` with `conclusion: SUCCESS` and a `completedAt`
// while its workflow run read completed/success. The merge lane refused "checks still running" for 29 hours. A check run with a conclusion and an end time has finished.
import { describe, expect, it } from 'vitest'
import { batchVerdict } from '../../src/core/batch-lane.js'
import { rollupVerdict } from '../../src/core/checks.js'
import { createMerger, MergeRefusedError } from '../../src/github-writes/merge-pr.js'
import { readPrChecks } from '../../packages/hub/src/github-read/pr-state.js'
import { readRequiredChecks } from '../../packages/hub/src/github-read/github-reads.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { isMergeChecksRead, mergeChecksResponse } from '../helpers/merge-checks-gh.js'

const REPO = 'docketship/docketship'
const HEAD = '1f28c6c000000000000000000000000000000000'

const stuck = { __typename: 'CheckRun', name: 'leak-scan', status: 'IN_PROGRESS', conclusion: 'SUCCESS', startedAt: '2026-12-11T17:03:20Z', completedAt: '2026-12-11T17:03:56Z' }
const running = { __typename: 'CheckRun', name: 'leak-scan', status: 'IN_PROGRESS', conclusion: null, startedAt: '2026-12-11T17:03:20Z', completedAt: null }
const green = { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-11T17:00:00Z', completedAt: '2026-12-11T17:02:00Z' }

/** `running` or `failing` when `mergeAtHead` refuses on `contexts`, `null` when it merges. */
async function mergeProblem(contexts: unknown[]): Promise<'running' | 'failing' | null> {
  const gh = fakeGitHub({
    run: (args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', closingIssuesReferences: [] })
      }
      if (isMergeChecksRead([...args])) return mergeChecksResponse(HEAD, contexts)
      if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ defaultBranchRef: { name: 'develop' } })
      return ''
    },
  })
  const merger = createMerger({ gh, reviewed: { get: () => undefined, has: () => false, mark: () => undefined } })
  try {
    await merger.mergeAtHead({ repo: REPO, number: 42 }, HEAD)
    return null
  } catch (error) {
    if (!(error instanceof MergeRefusedError)) throw error
    return /still running/.test(error.message) ? 'running' : 'failing'
  }
}

describe('a check run with a conclusion and an end time has finished (#46)', () => {
  it('merges a head whose `leak-scan` reads IN_PROGRESS with conclusion SUCCESS and a completedAt', async () => {
    expect(await mergeProblem([green, stuck])).toBeNull()
  })

  it('still refuses a head whose check run is IN_PROGRESS with no conclusion', async () => {
    expect(await mergeProblem([green, running])).toBe('running')
  })

  it('reads a stuck run that concluded FAILURE as failing', async () => {
    expect(await mergeProblem([green, { ...stuck, conclusion: 'FAILURE' }])).toBe('failing')
  })

  it('reads the rollup verdict from the conclusion and the end time', () => {
    expect(rollupVerdict([stuck])).toBe('success')
    expect(rollupVerdict([running])).toBe('pending')
    expect(rollupVerdict([{ ...stuck, completedAt: null }])).toBe('pending')
  })

  it('reads a batch candidate check as passing when its run holds a conclusion and an end time', () => {
    const context = (run: typeof stuck | typeof running) => [{ name: 'leak-scan', status: run.status, conclusion: run.conclusion, completedAt: run.completedAt }]
    expect(batchVerdict(context(stuck), ['leak-scan'])).toBe('pass')
    expect(batchVerdict(context(running), ['leak-scan'])).toBe('pending')
  })

  it('reads the hub fresh PR checks as success with the run end time', async () => {
    const page = (nodes: unknown[]) => JSON.stringify({ data: { repository: { pullRequest: { headRefOid: 'sha', mergeable: 'MERGEABLE', commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } }] } } } } })
    const read = (nodes: unknown[]) => readPrChecks(fakeGitHub({ run: async () => page(nodes) }), { repo: 'o/r', number: 5 })
    expect(await read([stuck])).toMatchObject({ checks: 'success', completedAt: '2026-12-11T17:03:56.000Z' })
    expect((await read([running])).checks).toBe('pending')
  })

  it('reads the required-check state of a stuck run as success', async () => {
    const read = (node: unknown) => readRequiredChecks(fakeGitHub({
      run: async (args) => args.some((a) => a.includes('/pulls?'))
        ? JSON.stringify({ number: 1, sha: 'one' })
        : JSON.stringify({ data: { repository: { pullRequest: { state: 'OPEN', headRefOid: 'one', commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [node], pageInfo: { hasNextPage: false, endCursor: null } } } } }] } } } } }),
    }), 'acme/app')
    expect(await read({ ...stuck, isRequired: true })).toEqual([{ number: 1, headSha: 'one', checks: [{ name: 'leak-scan', state: 'success', required: true }] }])
    expect(await read({ ...running, isRequired: true })).toEqual([{ number: 1, headSha: 'one', checks: [{ name: 'leak-scan', state: 'pending', required: true }] }])
  })
})
