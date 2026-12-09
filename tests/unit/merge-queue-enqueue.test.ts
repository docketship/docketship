// reqts/merge-queue-enqueue.md: a base branch with a merge queue takes `gh pr merge --auto`, not a direct squash. A base without one merges as before.
import { describe, expect, it } from 'vitest'
import { createMerger } from '../../src/github-writes/merge-pr.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { isMergeChecksRead, mergeChecksResponse } from '../helpers/merge-checks-gh.js'
import { blockerReadAnswer } from '../helpers/merge-blockers-gh.js'

const REPO = 'acme/widgets'
const HEAD = 'headsha1'
const RULES = `repos/${REPO}/rules/branches/develop?per_page=100`
const QUEUE_RULES = JSON.stringify([{ type: 'required_status_checks' }, { type: 'merge_queue', parameters: { merge_method: 'SQUASH' } }])
const PLAIN_RULES = JSON.stringify([{ type: 'required_status_checks' }, { type: 'pull_request' }])

type Rules = string | Error

function setup(rules: Rules, view: Record<string, unknown> = {}, defaultBranch = 'main') {
  const calls: string[][] = []
  const full = {
    state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop',
    closingIssuesReferences: [{ number: 30, url: `https://github.com/${REPO}/issues/30` }], ...view,
  }
  const gh = fakeGitHub({
    run: (args) => {
      calls.push([...args])
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify(full)
      if (isMergeChecksRead([...args])) return mergeChecksResponse(String(full.headRefOid), [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }])
      const blockerRead = blockerReadAnswer([...args])
      if (blockerRead !== undefined) return blockerRead
      if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ defaultBranchRef: { name: defaultBranch } })
      if (args[0] === 'api' && args[1] === RULES) {
        if (rules instanceof Error) throw rules
        return rules
      }
      return ''
    },
  })
  const merger = createMerger({ gh, reviewed: { get: () => undefined, has: () => false, mark: () => undefined } })
  return { merger, calls, merges: () => calls.filter((c) => c[0] === 'pr' && c[1] === 'merge'), closes: () => calls.filter((c) => c.join(' ').includes('state=closed')) }
}

describe('a base branch whose rules include merge_queue', () => {
  it('mergeAtHead enqueues with --auto and --match-head-commit, with no merge method, and answers queued', async () => {
    const { merger, merges } = setup(QUEUE_RULES)
    await expect(merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)).resolves.toEqual({ ok: true, closedIssues: [], queued: true })
    expect(merges()).toEqual([['pr', 'merge', '91', '--repo', REPO, '--auto', '--match-head-commit', HEAD]])
  })

  it('mergeOption enqueues too, at the head the page showed', async () => {
    const { merger, merges } = setup(QUEUE_RULES)
    const option = { project: REPO, id: `pr:${REPO}#91`, kind: 'pr', url: `https://github.com/${REPO}/pull/91` } as Parameters<typeof merger.mergeOption>[0]
    await expect(merger.mergeOption(option, HEAD)).resolves.toMatchObject({ ok: true, queued: true })
    expect(merges()).toEqual([['pr', 'merge', '91', '--repo', REPO, '--auto', '--match-head-commit', HEAD]])
  })

  it('reads the rules of the PR base branch, and closes no linked issue for a PR that has not merged', async () => {
    const { merger, calls, closes } = setup(QUEUE_RULES)
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    expect(calls).toContainEqual(['api', RULES])
    expect(closes()).toEqual([])
  })

  it('keeps every refusal that runs before the merge: a conflict is refused and nothing is enqueued', async () => {
    const { merger, merges } = setup(QUEUE_RULES, { mergeable: 'CONFLICTING' })
    await expect(merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)).rejects.toThrow(/merge conflict/)
    expect(merges()).toEqual([])
  })
})

describe('a base branch with no merge queue', () => {
  it('squash-merges as before and answers without queued', async () => {
    const { merger, merges } = setup(PLAIN_RULES)
    await expect(merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)).resolves.toEqual({ ok: true, closedIssues: [30] })
    expect(merges()).toEqual([['pr', 'merge', '91', '--repo', REPO, '--squash', '--match-head-commit', HEAD]])
  })

  it('treats a rules read that fails, or answers something that is not a rule list, as no queue', async () => {
    for (const rules of [new Error('HTTP 404: Not Found'), new Error('Resource not accessible by integration'), '', 'not json', '{"message":"Not Found"}']) {
      const { merger, merges } = setup(rules)
      await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
      expect(merges(), String(rules)).toEqual([['pr', 'merge', '91', '--repo', REPO, '--squash', '--match-head-commit', HEAD]])
    }
  })
})
