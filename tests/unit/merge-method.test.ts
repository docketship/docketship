// #1001: a PR whose value is its merge parents (a release PR into `prod`) lands as a merge commit; every other PR is squashed.
import { describe, expect, it } from 'vitest'
import type { PolicyValues } from '../../src/policy/keys.js'
import { PolicySchema } from '../../src/policy/keys.js'
import { createMerger } from '../../src/github-writes/merge-pr.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { isMergeChecksRead, mergeChecksResponse } from '../helpers/merge-checks-gh.js'

const REPO = 'acme/widgets'
const HEAD = 'headsha1'

function setup(view: Record<string, unknown>, policy: PolicyValues | null) {
  const calls: string[][] = []
  const full = {
    state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop',
    statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    closingIssuesReferences: [], ...view,
  }
  const gh = fakeGitHub({
    run: async (args) => {
      calls.push([...args])
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify(full)
      if (isMergeChecksRead([...args])) return mergeChecksResponse(String(full.headRefOid), full.statusCheckRollup)
      if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ defaultBranchRef: { name: 'main' } })
      return ''
    },
  })
  const merger = createMerger({ gh, reviewed: { get: () => undefined, has: () => false, mark: () => undefined }, repoFile: async () => policy })
  return { merger, method: () => calls.find((c) => c[0] === 'pr' && c[1] === 'merge')?.filter((a) => a === '--merge' || a === '--squash' || a === '--rebase') }
}

describe('merge method', () => {
  const mapped = { merge_method: { prod: 'merge' } } as PolicyValues

  it('accepts merge_method in the repo override file schema', () => {
    expect(PolicySchema.safeParse({ merge_method: { prod: 'merge' } }).success).toBe(true)
    expect(PolicySchema.safeParse({ merge_method: { prod: 'rebase' } }).success).toBe(true)
    expect(PolicySchema.safeParse({ merge_method: { prod: 'ff' } }).success).toBe(false)
  })

  it('passes --merge for a PR whose base branch the repo file maps to merge', async () => {
    const { merger, method } = setup({ baseRefName: 'prod' }, mapped)
    await merger.mergeAtHead({ repo: REPO, number: 5 }, HEAD)
    expect(method()).toEqual(['--merge'])
  })

  it('passes --rebase for a PR whose base branch the repo file maps to rebase (#1146)', async () => {
    const { merger, method } = setup({ baseRefName: 'develop' }, { merge_method: { develop: 'rebase' } })
    await merger.mergeAtHead({ repo: REPO, number: 5 }, HEAD)
    expect(method()).toEqual(['--rebase'])
  })

  it('the Merge button path sends the mapped method too (#1146)', async () => {
    const { merger, method } = setup({ baseRefName: 'develop' }, { merge_method: { develop: 'merge' } })
    await merger.mergeOption({ kind: 'pr', id: `pr:${REPO}#5`, headSha: HEAD, project: REPO, rung: 'task', title: 'feat: five', status: 'active', parentId: null, blockedBy: [] })
    expect(method()).toEqual(['--merge'])
  })

  it('passes --squash for a base branch the file does not map', async () => {
    const { merger, method } = setup({ baseRefName: 'develop' }, mapped)
    await merger.mergeAtHead({ repo: REPO, number: 5 }, HEAD)
    expect(method()).toEqual(['--squash'])
  })

  it('passes --merge for a PR carrying the merge-commit label, with no file', async () => {
    const { merger, method } = setup({ labels: [{ name: 'merge-commit' }] }, null)
    await merger.mergeAtHead({ repo: REPO, number: 5 }, HEAD)
    expect(method()).toEqual(['--merge'])
  })

  it('passes --squash for a PR with no mapping and no label', async () => {
    const { merger, method } = setup({}, null)
    await merger.mergeAtHead({ repo: REPO, number: 5 }, HEAD)
    expect(method()).toEqual(['--squash'])
  })
})
