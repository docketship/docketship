// docketship#2273: replaces the bridge tests 'merges only the named open closing PR and refuses held PRs' and 'refuses a moved head, a hold path, or develop-to-main even if a head was reviewed'
// (tests/integration/row-action-route.test.ts). `merge` on a story row whose thread ended `WAITING ON JAMES: merge PR #9` merges the closing PR only when it is green and mergeable under the
// repo's floors and the page showed its head (packages/hub/src/row-github-verbs.ts `floors`, `mergeVerdictIn`). Each refusal is a 409 that merges nothing and does not resume the thread.
// The rig is tests/helpers/hub-rig.ts: a hub, a fake agent that holds the story's thread, a mirror seeded with the story and its PR, and a recording `gh`.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import type { MirrorPr } from '../../../src/github-mirror/types.js'
import { iso, issue, keyOf, post, rig, stopRigs, threadOf, REPO, type Rig } from '../../helpers/hub-rig.js'

vi.setConfig({ testTimeout: 30_000 })
afterEach(stopRigs)

const ADDR = REPO.toLowerCase()
const HEAD = '9'.repeat(40)
const WAITING = threadOf(7, 'p-beta', {
  runs: [{ status: 'completed', ordinal: 1, requestedAt: iso('2026-11-06T11:00:30Z'), runId: 'run-7' }],
  messages: [
    { id: 'm2', role: 'assistant', createdAt: iso('2026-11-06T11:50:00Z'), text: 'PR is up.\nWAITING ON JAMES: merge PR #9', streaming: false, createdBy: null },
    { id: 'm1', role: 'user', createdAt: iso('2026-11-06T11:00:10Z'), text: 'Work story 7', streaming: false, createdBy: null },
  ],
})

/** The PR that closes story 7: green, mergeable, and under no hold unless `over` or `ext` adds one. */
const closingPr = (over: Partial<MirrorPr> = {}, ext: Record<string, unknown> = {}): MirrorPr => ({
  number: 9, title: 'feat: pr 9', state: 'open', draft: false, headSha: HEAD, headRef: 'story/7-x', baseRef: 'develop', updatedAt: '2026-11-06T11:00:00Z', labels: [], checks: 'success',
  ext: { url: `https://github.com/${REPO}/pull/9`, mergeable: 'MERGEABLE', closingIssues: [7], body: '', reviewDecision: null, files: [], filesTruncated: false, ...ext }, ...over,
})

/** A `gh` that records each call and answers the merger's reads. */
const recordingGh = (calls: string[][], queue = false) => ({
  async run(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
    calls.push([...args])
    if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', closingIssuesReferences: [{ url: `https://github.com/${REPO}/issues/7` }] }), stderr: '' }
    if (args[0] === 'api' && args[1] === 'graphql') return { stdout: JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { contexts: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }] } } } } }), stderr: '' }
    if (args[0] === 'api' && String(args[1]).includes('/rules/branches/')) return { stdout: JSON.stringify(queue ? [{ type: 'merge_queue' }] : [{ type: 'pull_request' }]), stderr: '' }
    if (args[0] === 'repo' && args[1] === 'view') return { stdout: JSON.stringify({ defaultBranchRef: { name: 'develop' } }), stderr: '' }
    if (args[0] === 'api' && args.some((a) => a.endsWith('contents/.github/docketship.yml'))) throw Object.assign(new Error('HTTP 404'), { stdout: 'HTTP/2.0 404 Not Found\r\n\r\n' })
    return { stdout: '', stderr: '' }
  },
})

const policyOf = (over: Partial<typeof DEFAULT_REPO_POLICY> = {}) => ({ repos: { [ADDR]: { ...DEFAULT_REPO_POLICY, risk: 'low' as const, ...over } } })
let calls: string[][] = []
/** Story 7 lists PR 9 among its closing PRs, so its row reads `in-review` under the thread's `WAITING ON JAMES: merge PR #9`. */
const story = issue(7, { ext: { prs: [{ number: 9, state: 'OPEN', baseRefName: 'develop', body: 'Closes #7' }], blockedBy: { total: 0, nodes: [] } } })
const start = (pr: MirrorPr, policy = policyOf(), queue = false): Promise<Rig> => rig({ issues: [story], prs: [pr], rows: { policy: () => policy }, betaThreads: [WAITING], gh: recordingGh(calls, queue) })
const sent = (r: Rig) => (r.machines.beta?.inbox ?? []).filter((m) => m.kind === 'message')
const merges = (): string[][] => calls.filter((c) => c[0] === 'pr' && c[1] === 'merge')

describe('merge on a story row whose thread waits for the merge of its closing PR', () => {
  it('merges the closing PR when it is green, mergeable, under no hold, and the page showed its head', async () => {
    calls = []
    const r = await start(closingPr())
    expect((await post(r, keyOf(7), 'merge', { headSha: HEAD })).status).toBe(200)
    expect(merges()).toEqual([['pr', 'merge', '9', '--repo', REPO, '--squash', '--match-head-commit', HEAD]])
    expect(sent(r)).toEqual([expect.objectContaining({ threadId: WAITING.threadId, text: 'James merged PR #9. Continue the story.' })])
  })

  // reqts/merge-queue-enqueue.md: the base has a merge queue, so the press enqueues, and the thread is told the PR has not merged.
  it('enqueues the closing PR when its base has a merge queue, and tells the thread it is queued, not merged', async () => {
    calls = []
    const r = await start(closingPr(), policyOf(), true)
    expect((await post(r, keyOf(7), 'merge', { headSha: HEAD })).status).toBe(200)
    expect(merges()).toEqual([['pr', 'merge', '9', '--repo', REPO, '--auto', '--match-head-commit', HEAD]])
    expect(sent(r)).toEqual([expect.objectContaining({ threadId: WAITING.threadId, text: 'James added PR #9 to the merge queue. It has not merged yet; do not close the story until it does.' })])
  })

  it.each([
    { floor: 'the closing PR has no passing checks', pr: closingPr({ checks: 'pending' }), headSha: HEAD },
    { floor: 'the closing PR conflicts with its base', pr: closingPr({}, { mergeable: 'CONFLICTING' }), headSha: HEAD },
    { floor: 'the head moved from the one the page showed', pr: closingPr(), headSha: 'f'.repeat(40) },
    { floor: 'a mergeHold holdPath matches a changed file', pr: closingPr({}, { files: ['infra/shared/file'] }), headSha: HEAD, policy: policyOf({ mergeHold: { hold: [], holdPaths: ['infra/shared/*'], labels: [] } }) },
    { floor: 'the PR promotes develop to main', pr: closingPr({ headRef: 'develop', baseRef: 'main' }), headSha: HEAD, policy: policyOf({ promotionBranch: 'main' }) },
  ])('answers 409, merges nothing and sends the thread nothing when $floor', async ({ pr, headSha, policy }) => {
    calls = []
    const r = await start(pr, policy)
    expect((await post(r, keyOf(7), 'merge', { headSha })).status).toBe(409)
    expect(merges()).toEqual([])
    expect(sent(r)).toEqual([])
  })
})
