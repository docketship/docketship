// #313: auto-merge merges the head sha the automation record names, so a commit pushed after the record is never merged unreviewed.
import { describe, expect, it } from 'vitest'
import { mergeThenRecord } from '../../packages/hub/src/automation/github-effects.js'
import type { AutomationAction, AutomationRecord } from '../../src/core/model.js'
import { createMerger, MergeRefusedError } from '../../src/github-writes/merge-pr.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { isMergeChecksRead, mergeChecksResponse } from '../helpers/merge-checks-gh.js'
import { blockerReadAnswer, type FakeBlocker } from '../helpers/merge-blockers-gh.js'

const REPO = 'acme/widgets'
const HEAD = 'headsha1'
const DENIED = 'GraphQL: Resource not accessible by integration (repository.pullRequest.statusCheckRollup.nodes.0.commit.statusCheckRollup.contexts.nodes.0.checkSuite.workflowRun)'

interface SetupOptions {
  checksError?: string
  blockers?: Record<string, readonly FakeBlocker[]>
  blockerError?: string
  reviewedSha?: string
  queue?: boolean
  preMerge?: () => Promise<void>
  mergeError?: string
  updateError?: string
}

function setup(view: Record<string, unknown> = {}, defaultBranch = 'main', opts: SetupOptions = {}) {
  const calls: string[][] = []
  const { statusCheckRollup, ...full } = {
    state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop',
    statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }] as unknown[],
    closingIssuesReferences: [{ number: 30, url: `https://github.com/${REPO}/issues/30` }], ...view,
  }
  const gh = fakeGitHub({
    run: (args) => {
      calls.push([...args])
      if (opts.mergeError !== undefined && args[0] === 'pr' && args[1] === 'merge') throw new Error(opts.mergeError)
      if (opts.updateError !== undefined && args.join(' ').includes('/update-branch')) throw new Error(opts.updateError)
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify(args.join(' ').includes('statusCheckRollup') ? { ...full, statusCheckRollup } : full)
      if (isMergeChecksRead([...args])) {
        if (opts.checksError !== undefined) throw new Error(opts.checksError)
        return mergeChecksResponse(String(full.headRefOid), statusCheckRollup)
      }
      if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ defaultBranchRef: { name: defaultBranch } })
      if (opts.queue === true && args[0] === 'api' && String(args[1]).includes('/rules/branches/')) return JSON.stringify([{ type: 'merge_queue' }])
      const blockerRead = blockerReadAnswer([...args], opts.blockers)
      if (blockerRead !== undefined) {
        if (opts.blockerError !== undefined) throw new Error(opts.blockerError)
        return blockerRead
      }
      return ''
    },
  })
  const has = (key: string, sha: string): boolean => key === `pr:${REPO}#91` && sha === opts.reviewedSha
  const merger = createMerger({ gh, reviewed: { get: () => opts.reviewedSha, has, mark: () => undefined }, ...(opts.preMerge === undefined ? {} : { preMerge: opts.preMerge }) })
  return { merger, calls, merges: () => calls.filter((c) => c[0] === 'pr' && c[1] === 'merge'), updates: () => calls.filter((c) => c.join(' ').includes('/update-branch')) }
}

describe('mergeAtHead', () => {
  it('squash-merges with --match-head-commit set to the recorded sha', async () => {
    const { merger, merges } = setup()
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    expect(merges()).toEqual([['pr', 'merge', '91', '--repo', REPO, '--squash', '--match-head-commit', HEAD]])
  })

  it('refuses with "PR changed, review again" when the head moved past the recorded sha, and merges nothing', async () => {
    const { merger, merges } = setup({ headRefOid: 'newer-sha' })
    await expect(merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)).rejects.toThrow(new MergeRefusedError('PR changed, review again'))
    expect(merges()).toEqual([])
  })

  it('answers ok and merges nothing when the PR already merged at the recorded sha, as when GitHub\'s own auto-merge won the race', async () => {
    const { merger, merges, calls } = setup({ state: 'MERGED' })
    // The PR merged into develop, not the default branch, so GitHub left its linked issue open; the effect still closes it.
    await expect(merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)).resolves.toEqual({ ok: true, closedIssues: [30] })
    expect(merges()).toEqual([])
    expect(calls.some((c) => c.join(' ').includes(`repos/${REPO}/issues/30`))).toBe(true)
  })

  it('still refuses a closed PR, and a PR merged at another head', async () => {
    await expect(setup({ state: 'CLOSED' }).merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)).rejects.toThrow(new MergeRefusedError('#91 is closed, not open'))
    await expect(setup({ state: 'MERGED', headRefOid: 'newer-sha' }).merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)).rejects.toThrow(new MergeRefusedError('PR changed, review again'))
  })

  it('needs no reviewed record, since an auto PR carries no review hold', async () => {
    const { merger, merges } = setup()
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    expect(merges()).toHaveLength(1)
  })

  it('still refuses a draft, a conflict and failing checks', async () => {
    for (const view of [{ isDraft: true }, { mergeable: 'CONFLICTING' }, { statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' }] }]) {
      const { merger, merges } = setup(view)
      await expect(merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)).rejects.toBeInstanceOf(MergeRefusedError)
      expect(merges()).toEqual([])
    }
  })

  it('counts only the newest run of a re-run check (#1927)', async () => {
    const failed = { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-11-01T10:00:00Z', completedAt: '2026-11-01T10:05:00Z' }
    const passed = { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-11-01T11:00:00Z', completedAt: '2026-11-01T11:05:00Z' }
    const rerun = setup({ statusCheckRollup: [failed, passed] })
    await rerun.merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    expect(rerun.merges()).toHaveLength(1)
    const failedLater = { ...failed, startedAt: '2026-11-01T12:00:00Z', completedAt: '2026-11-01T12:05:00Z' }
    const regressed = setup({ statusCheckRollup: [failed, passed, failedLater] })
    await expect(regressed.merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)).rejects.toBeInstanceOf(MergeRefusedError)
    expect(regressed.merges()).toEqual([])
    const status = (state: string, createdAt: string) => ({ __typename: 'StatusContext', context: 'ci/legacy', state, createdAt })
    const legacy = setup({ statusCheckRollup: [status('FAILURE', '2026-11-01T10:00:00Z'), status('SUCCESS', '2026-11-01T11:00:00Z')] })
    await legacy.merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    expect(legacy.merges()).toHaveLength(1)
  })

  it('marks UNKNOWN mergeability and running checks retryable, and a conflict or failing checks not', async () => {
    const running = { statusCheckRollup: [{ __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: null }] }
    const failing = { statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' }] }
    const cases: Array<[Record<string, unknown>, boolean]> = [[{ mergeable: 'UNKNOWN' }, true], [running, true], [{ mergeable: 'CONFLICTING' }, false], [failing, false], [{ isDraft: true }, false]]
    for (const [view, retryable] of cases) {
      const { merger } = setup(view)
      const error = await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(MergeRefusedError)
      expect((error as MergeRefusedError).retryable).toBe(retryable)
    }
  })

  // A GitHub App token without Actions read gets "Resource not accessible by integration" from `gh pr view --json statusCheckRollup`,
  // since gh's rollup fragment reads checkSuite.workflowRun. Six docketship PRs lost their sha to that error on 2026-10-27..29.
  it('reads checks without asking gh pr view for statusCheckRollup, and with no workflowRun field in the query', async () => {
    const { merger, calls, merges } = setup()
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    const view = calls.find((c) => c[0] === 'pr' && c[1] === 'view')
    expect(view?.join(' ')).not.toContain('statusCheckRollup')
    const checks = calls.find(isMergeChecksRead)
    expect(checks?.join(' ')).not.toContain('workflowRun')
    expect(merges()).toHaveLength(1)
  })

  it('refuses retryably when the check read is denied to the token, so the auto-merge rule keeps the sha', async () => {
    const { merger, merges } = setup({}, 'main', { checksError: DENIED })
    const error = await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MergeRefusedError)
    expect((error as MergeRefusedError).retryable).toBe(true)
    expect(merges()).toEqual([])
  })

  it('refuses retryably when the checks it read belong to another head commit', async () => {
    const calls: string[][] = []
    const gh = fakeGitHub({
      run: (args) => {
        calls.push([...args])
        if (isMergeChecksRead([...args])) return mergeChecksResponse('older-sha', [])
        return JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', closingIssuesReferences: [] })
      },
    })
    const merger = createMerger({ gh, reviewed: { get: () => undefined, has: () => false, mark: () => undefined } })
    const error = await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD).catch((e: unknown) => e)
    expect((error as MergeRefusedError).retryable).toBe(true)
    expect(calls.filter((c) => c[0] === 'pr' && c[1] === 'merge')).toEqual([])
  })

  it('closes the linked issues when the base is not the default branch, as the Merge button does', async () => {
    const { merger, calls } = setup()
    const result = await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    expect(result.closedIssues).toEqual([30])
    expect(calls.some((c) => c[0] === 'api' && c[1] === `repos/${REPO}/issues/30`)).toBe(true)
  })
})

// docketship#1833: GitHub refuses GraphQL mergePullRequest for a PR in a stack; #1363, #1381, #1664 and #1552 lost their sha to it.
describe('mergeAtHead on a stacked PR', () => {
  const STACKED = 'GraphQL: This pull request is part of a stack and must be merged using the asynchronous merge REST API. For more information, see https://docs.github.com/rest/pulls/pulls#merge-a-pull-request-asynchronously (mergePullRequest)'
  const UUID = '51a684a0-4218-4a31-9494-49b1139edd5f'

  function stacked(results: Array<Record<string, unknown> | Error>, put: Record<string, unknown> | Error = { status: 'pending', details: { uuid: UUID } }) {
    const calls: string[][] = []
    const slept: number[] = []
    const view = { state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', closingIssuesReferences: [] }
    const gh = fakeGitHub({
      run: (args) => {
        calls.push([...args])
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify(view)
        if (isMergeChecksRead([...args])) return mergeChecksResponse(HEAD, [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }])
        if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ defaultBranchRef: { name: 'main' } })
        if (args[0] === 'pr' && args[1] === 'merge') throw new Error(STACKED)
        if (args[0] === 'api' && args[1] === `repos/${REPO}/pulls/91/merge-async`) {
          if (put instanceof Error) throw put
          return JSON.stringify(put)
        }
        if (args[0] === 'api' && args[1] === `repos/${REPO}/pulls/91/merge-async/${UUID}`) {
          const next = results.shift() ?? { status: 'pending', details: { uuid: UUID } }
          if (next instanceof Error) throw next
          return JSON.stringify(next)
        }
        return ''
      },
    })
    const merger = createMerger({ gh, reviewed: { get: () => undefined, has: () => false, mark: () => undefined }, sleep: async (ms) => { slept.push(ms) } })
    return { merger, calls, slept, asyncCalls: () => calls.filter((c) => c[0] === 'api' && String(c[1]).includes('/merge-async')) }
  }

  it('merges through the asynchronous merge API with the recorded sha and method, and polls until GitHub reports merged', async () => {
    const { merger, asyncCalls } = stacked([{ status: 'pending', details: { uuid: UUID } }, { status: 'merged', details: { sha: 'merge-sha' } }])
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    const [put, ...polls] = asyncCalls()
    expect(put).toEqual(['api', `repos/${REPO}/pulls/91/merge-async`, '-X', 'PUT', '-f', 'merge_method=squash', '-f', 'merge_action=direct_merge', '-f', `sha=${HEAD}`])
    expect(polls).toEqual([['api', `repos/${REPO}/pulls/91/merge-async/${UUID}`], ['api', `repos/${REPO}/pulls/91/merge-async/${UUID}`]])
  })

  it('refuses with GitHub\'s message, not retryably, when the asynchronous merge fails', async () => {
    const { merger } = stacked([{ status: 'failed', details: { message: 'Head branch was modified' } }])
    const error = await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MergeRefusedError)
    expect((error as MergeRefusedError).message).toContain('Head branch was modified')
    expect((error as MergeRefusedError).retryable).toBe(false)
  })

  it('refuses retryably when the asynchronous merge is still pending after its polls, so a later tick asks again', async () => {
    const { merger, slept } = stacked([])
    const error = await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MergeRefusedError)
    expect((error as MergeRefusedError).retryable).toBe(true)
    expect(slept.length).toBeGreaterThan(0)
  })

  it('refuses retryably when GitHub answers 409 because an earlier request for the PR is still running', async () => {
    const { merger } = stacked([], new Error('gh: A merge request is already pending (HTTP 409)'))
    const error = await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD).catch((e: unknown) => e)
    expect((error as MergeRefusedError).retryable).toBe(true)
  })

  it('refuses retryably when a read of the result fails, since GitHub already accepted the merge', async () => {
    const { merger } = stacked([new Error('Unexpected end of JSON input')])
    const error = await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD).catch((e: unknown) => e)
    expect((error as MergeRefusedError).retryable).toBe(true)
  })

  it('treats a PUT that answers merged, with no details, as merged', async () => {
    const { merger, asyncCalls } = stacked([], { status: 'merged' })
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    expect(asyncCalls()).toHaveLength(1)
  })
})

// docketship#4801: the lane's row hold reads the hub's held copy of an issue, which can lack a `blocked_by` link GitHub already has. The lane reads the links from GitHub right before it merges.
describe('mergeAtHead reads the closing issues\' blocked_by links from GitHub (docketship#4801)', () => {
  const PR = { repo: REPO, number: 91 }
  const blocked = { [`${REPO}#30`]: [{ ref: `${REPO}#9` }] }
  const refusalOf = async (run: Promise<unknown>): Promise<MergeRefusedError> => (await run.catch((e: unknown) => e)) as MergeRefusedError

  it('sends no merge call while a closing issue has an open blocker, and says which one', async () => {
    const { merger, merges } = setup({}, 'main', { blockers: blocked })
    const error = await refusalOf(merger.mergeAtHead(PR, HEAD))
    expect(error).toBeInstanceOf(MergeRefusedError)
    expect(error.message).toBe(`#91 closes an issue still blocked by ${REPO}#9`)
    expect(error.retryable).toBe(true)
    expect(error.offerNext).toBe(true)
    expect(merges()).toEqual([])
  })

  it('names a blocker in another repo, and each blocker of each closing issue once', async () => {
    const two = [{ url: `https://github.com/${REPO}/issues/30` }, { url: `https://github.com/${REPO}/issues/31` }]
    const { merger, merges } = setup({ closingIssuesReferences: two }, 'main', { blockers: { [`${REPO}#30`]: [{ ref: 'other/repo#4' }, { ref: `${REPO}#9` }], [`${REPO}#31`]: [{ ref: `${REPO}#9` }] } })
    await expect(merger.mergeAtHead(PR, HEAD)).rejects.toThrow(`#91 closes an issue still blocked by other/repo#4, ${REPO}#9`)
    expect(merges()).toEqual([])
  })

  it('merges when every blocker is closed, and when the only open blocker is an issue the same PR closes', async () => {
    const closed = setup({}, 'main', { blockers: { [`${REPO}#30`]: [{ ref: `${REPO}#9`, state: 'closed' }] } })
    await closed.merger.mergeAtHead(PR, HEAD)
    expect(closed.merges()).toHaveLength(1)
    // No open blocker in the count, so the lane reads no list.
    expect(closed.calls.some((c) => String(c[1]).includes('/dependencies/blocked_by'))).toBe(false)
    const two = [{ url: `https://github.com/${REPO}/issues/30` }, { url: `https://github.com/${REPO}/issues/31` }]
    const own = setup({ closingIssuesReferences: two }, 'main', { blockers: { [`${REPO}#30`]: [{ ref: 'Acme/Widgets#31' }] } })
    await own.merger.mergeAtHead(PR, HEAD)
    expect(own.merges()).toHaveLength(1)
  })

  // GitHub leaves a blocker in a repo the token cannot read out of the list, with no error, and still counts it.
  it('sends no merge call when GitHub counts an open blocker that it leaves out of the list', async () => {
    const { merger, merges } = setup({}, 'main', { blockers: { [`${REPO}#30`]: [{ ref: 'private/repo#1', hidden: true }] } })
    const error = await refusalOf(merger.mergeAtHead(PR, HEAD))
    expect(error.message).toBe(`#91 closes an issue still blocked by an issue this GitHub token cannot read (on ${REPO}#30)`)
    expect(error.retryable).toBe(true)
    expect(merges()).toEqual([])
  })

  it('sends no merge call when the links cannot be read, and tries again later', async () => {
    const { merger, merges } = setup({}, 'main', { blockers: blocked, blockerError: 'gh: HTTP 502' })
    const error = await refusalOf(merger.mergeAtHead(PR, HEAD))
    expect(error.message).toContain(`#91: could not read the blocked_by links of ${REPO}#30`)
    expect(error.retryable).toBe(true)
    expect(error.offerNext).toBe(true)
    expect(merges()).toEqual([])
  })

  it('reads the links after the pre-merge command, so a link added while it ran holds the merge', async () => {
    const blockers: Record<string, FakeBlocker[]> = {}
    const { merger, merges } = setup({}, 'main', { blockers, preMerge: async () => { blockers[`${REPO}#30`] = [{ ref: `${REPO}#9` }] } })
    await expect(merger.mergeAtHead(PR, HEAD)).rejects.toThrow('still blocked by')
    expect(merges()).toEqual([])
  })

  it('sends no queue call either on a base with a merge queue', async () => {
    const { merger, merges } = setup({}, 'main', { blockers: blocked, queue: true })
    await expect(merger.mergeAtHead(PR, HEAD)).rejects.toThrow('still blocked by')
    expect(merges()).toEqual([])
  })

  it('merges a head the owner marked reviewed, which skips every hold', async () => {
    const { merger, merges } = setup({}, 'main', { blockers: blocked, reviewedSha: HEAD })
    await merger.mergeAtHead(PR, HEAD)
    expect(merges()).toHaveLength(1)
  })

  it('leaves the owner\'s Merge press as it was', async () => {
    const { merger, merges, calls } = setup({}, 'main', { blockers: blocked })
    await merger.mergeOption({ id: `pr:${REPO}#91`, kind: 'pr', headSha: HEAD } as Parameters<typeof merger.mergeOption>[0])
    expect(merges()).toHaveLength(1)
    // Reads after the merge are the linked issue's label read (docketship#4857), which shares the blocker summary's path.
    const beforeMerge = calls.slice(0, calls.findIndex((c) => c[0] === 'pr' && c[1] === 'merge'))
    expect(beforeMerge.filter((c) => blockerReadAnswer(c) !== undefined)).toEqual([])
  })
})

// docketship#5143: a base that requires up-to-date branches refuses the lane's merge, and the lane spent the head on that refusal while nothing updated the branch.
describe('mergeAtHead on a head behind a base that requires up-to-date branches (docketship#5143)', () => {
  const PR = { repo: REPO, number: 91 }
  const BEHIND = 'Command failed: gh pr merge 91\nX Pull request acme/widgets#91 is not mergeable: the head branch is not up to date with the base branch.'
  const action: Extract<AutomationAction, { rule: 'auto-merge' }> = { rule: 'auto-merge', subject: `pr:${REPO}#91`, pr: { ...PR, url: `https://github.com/${REPO}/pull/91` }, headSha: HEAD }
  const refusalOf = async (run: Promise<unknown>): Promise<MergeRefusedError> => (await run.catch((e: unknown) => e)) as MergeRefusedError

  async function laneMerge(merger: ReturnType<typeof setup>['merger']) {
    const records: AutomationRecord[] = []
    const performed = await mergeThenRecord({
      merge: (pr, headSha) => merger.mergeAtHead(pr, headSha),
      readLedger: () => ({ automation: records }),
      recordAutomation: (record) => void records.push(record),
      newId: () => 'id-1',
      now: () => new Date('2026-12-03T00:00:00Z'),
      warn: () => undefined,
    }, action)
    return { performed, records }
  }

  it('calls update-branch with expected_head_sha set to the head', async () => {
    const { merger, merges, updates } = setup({}, 'main', { mergeError: BEHIND })
    await merger.mergeAtHead(PR, HEAD).catch(() => undefined)
    expect(merges()).toHaveLength(1)
    expect(updates()).toEqual([['api', '-X', 'PUT', `repos/${REPO}/pulls/91/update-branch`, '-f', `expected_head_sha=${HEAD}`]])
  })

  it('does the same for the GraphQL wording of the refusal', async () => {
    const { merger, updates } = setup({}, 'main', { mergeError: 'GraphQL: Head branch is out of date. Review and try the merge again. (mergePullRequest)' })
    await merger.mergeAtHead(PR, HEAD).catch(() => undefined)
    expect(updates()).toHaveLength(1)
  })

  it('refuses retryably, so the lane writes no spent record for the head', async () => {
    const { merger } = setup({}, 'main', { mergeError: BEHIND })
    const error = await refusalOf(merger.mergeAtHead(PR, HEAD))
    expect(error).toBeInstanceOf(MergeRefusedError)
    expect(error.retryable).toBe(true)
    expect(error.offerNext).toBe(false)
    expect(error.updated).toBe(true)
    expect(error.message).toBe('#91 is behind develop; GitHub is updating its branch, so the merge waits for the new head')
    const { performed, records } = await laneMerge(setup({}, 'main', { mergeError: BEHIND }).merger)
    expect(performed.outcome).toBe('refused')
    // docketship#5280: no `auto-merge` record (the head stays unspent); a `merge-updated` record holds the base's other PRs while the new head runs checks.
    expect(records).toEqual([{ threadId: action.subject, rule: 'merge-updated', key: HEAD, value: null, at: '2026-12-03T00:00:00.000Z', messageId: null }])
  })

  it('refuses retryably and lets the lane offer the next PR when GitHub does not update the branch', async () => {
    const { merger } = setup({}, 'main', { mergeError: BEHIND, updateError: 'Command failed: gh api\ngh: Resource not accessible by integration (HTTP 403)' })
    const error = await refusalOf(merger.mergeAtHead(PR, HEAD))
    expect(error.message).toBe('#91 is behind develop and GitHub did not update its branch: gh: Resource not accessible by integration (HTTP 403)')
    expect(error.retryable).toBe(true)
    expect(error.offerNext).toBe(true)
    expect(error.updated).toBe(false)
  })

  it('spends the head with the reason when updating the branch hits a merge conflict', async () => {
    const { merger } = setup({}, 'main', { mergeError: BEHIND, updateError: 'gh: merge conflict between base and head (HTTP 422)' })
    const { performed, records } = await laneMerge(merger)
    expect(performed.outcome).toBe('failed')
    expect(records).toEqual([expect.objectContaining({ key: HEAD, value: '#91 is behind develop, and updating its branch hits a merge conflict with develop; resolve the conflict' })])
  })

  it('updates no branch for any other merge failure', async () => {
    const { merger, updates } = setup({}, 'main', { mergeError: 'gh: HTTP 502' })
    await expect(merger.mergeAtHead(PR, HEAD)).rejects.toThrow('HTTP 502')
    expect(updates()).toEqual([])
  })
})
