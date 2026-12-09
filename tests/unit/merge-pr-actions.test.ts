// docketship#2273: the merger behind the Merge and Mark reviewed buttons (INBOX-7 #26, #363, #431, #1399), ported from the bridge's `merge` and `mark-reviewed` action tests.
// The hub's `rows/{id}:merge` and `:mark-reviewed` call `createMerger` on the row's action target (packages/hub/src/row-github-verbs.ts), so each refusal below is the hub's too.
// The verb boundary (admission 409, the role gate, the read-back) is in tests/integration/hub/row-github-verbs.test.ts.
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { CarriedPress, PressStore } from '../../src/github-writes/carried-press.js'
import { createMerger, MergeRefusedError } from '../../src/github-writes/merge-pr.js'
import { ReviewedStore } from '../../src/state/reviewed-store.js'
import { reviewMessage } from '../../src/templates/briefs.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { isMergeChecksRead, mergeChecksResponse } from '../helpers/merge-checks-gh.js'
import { issueFacts, prSnapshot, rowFeed, targetFor } from '../helpers/row-feed.js'
import { tmpDir } from '../helpers/tmp.js'

const REPO = 'acme/widgets'
const HEAD = 'headsha1'
const PR = `pr:${REPO}#91`

interface PrView {
  state?: string
  isDraft?: boolean
  mergeable?: string
  labels?: { name: string }[]
  headRefOid?: string
  baseRefName?: string
  statusCheckRollup?: unknown[]
  closingIssuesReferences?: { number: number; url: string }[]
}

const GREEN = [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }]
const RED = [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' }]
const NEEDS_REVIEW = [{ name: 'needs-review' }]

/** The PR row reads `review` under the core's default policy (risk some) and `merge` under a low-risk repo with auto-merge off. */
function setup(opts: { view?: PrView; defaultBranch?: string; prState?: 'review' | 'merge'; labelRemoveError?: string; /** The labels of each linked issue by number; a number mapped to null fails to read. */ issueLabels?: Record<number, string[] | null> } = {}) {
  const story = issueFacts(REPO, 30, { title: 'A story' })
  const snapshot = prSnapshot(REPO, 91, { title: 'feat: widgets', headSha: HEAD })
  const feed = rowFeed({ issues: [story], prs: [snapshot], ...(opts.prState === 'merge' ? { policy: { [REPO]: { risk: 'low' } } } : {}) })
  const pr = targetFor(feed, PR)
  const view: Required<PrView> = {
    state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', statusCheckRollup: GREEN,
    closingIssuesReferences: [{ number: 30, url: `https://github.com/${REPO}/issues/30` }], ...opts.view,
  }
  const ghCalls: string[][] = []
  const gh = fakeGitHub({
    run: (args): string => {
      ghCalls.push([...args])
      const line = args.join(' ')
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify(view)
      if (isMergeChecksRead([...args])) return mergeChecksResponse(view.headRefOid, view.statusCheckRollup)
      if (line === `repo view ${REPO} --json defaultBranchRef`) return JSON.stringify({ defaultBranchRef: { name: opts.defaultBranch ?? 'main' } })
      if (line.startsWith(`pr merge 91 --repo ${REPO} --squash`)) return ''
      if (line === `api repos/${REPO}/issues/91/labels/needs-review -X DELETE`) {
        if (opts.labelRemoveError !== undefined) throw new Error(opts.labelRemoveError)
        return ''
      }
      if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/91/comments`) return '{}'
      const linked = args[0] === 'api' && args.length === 2 ? new RegExp(`^repos/${REPO}/issues/(\\d+)$`).exec(args[1] ?? '')?.[1] : undefined
      if (linked !== undefined) {
        const labels = opts.issueLabels?.[Number(linked)]
        if (labels === null) throw new Error('gh: rate limited')
        return JSON.stringify({ labels: (labels ?? []).map((name) => ({ name })) })
      }
      if (args[0] === 'api' && args[1]?.startsWith(`repos/${REPO}/issues/`) && args.includes('PATCH')) return '{}'
      throw new Error(`unexpected gh ${line}`)
    },
  })
  const reviewed = new ReviewedStore(join(tmpDir('merge-pr-actions-'), 'reviewed.json'))
  const readIssue = vi.fn(async () => undefined)
  const { mergeOption, mergeAtHead, markReviewed } = createMerger({ gh, reviewed, readIssue })
  const calls = (needle: string) => ghCalls.filter((c) => c.join(' ').includes(needle))
  return { mergeOption, mergeAtHead, markReviewed, ghCalls, calls, pr, story: targetFor(feed, `story:${REPO}#30`), reviewed, readIssue }
}

const refusal = async (promise: Promise<unknown>): Promise<MergeRefusedError> => {
  const error = await promise.then(() => null, (e: unknown) => e)
  expect(error).toBeInstanceOf(MergeRefusedError)
  return error as MergeRefusedError
}

describe('merge refusals', () => {
  // #3191: James's Merge press on a held PR's card is the review, so no Mark reviewed comes first.
  it('merges a PR in review at the head on James\'s press, with no Mark reviewed first', async () => {
    const { mergeOption, pr, calls, reviewed } = setup()
    expect(pr.prState).toBe('review')
    await mergeOption(pr)
    expect(reviewed.has(pr.id, HEAD)).toBe(false)
    expect(calls('pr merge')).toEqual([['pr', 'merge', '91', '--repo', REPO, '--squash', '--match-head-commit', HEAD]])
  })

  it('refuses when the PR still carries the needs-review label on the re-read', async () => {
    const { mergeOption, pr, calls } = setup({ prState: 'merge', view: { labels: NEEDS_REVIEW } })
    expect((await refusal(mergeOption(pr))).message).toContain('needs-review')
    expect(calls('pr merge')).toEqual([])
  })

  it('refuses naming red checks when the re-read finds a failing check', async () => {
    const { mergeOption, pr, calls } = setup({ prState: 'merge', view: { statusCheckRollup: RED } })
    const error = await refusal(mergeOption(pr))
    expect(error.message).toMatch(/checks.*failing/i)
    expect(error.retryable).toBe(false)
    expect(calls('pr merge')).toEqual([])
  })

  it.each([
    ['a CheckRun ending ERROR', { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'ERROR' }],
    ['a CheckRun ending STALE', { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'STALE' }],
    ['a StatusContext in ERROR', { __typename: 'StatusContext', context: 'ci/legacy', state: 'ERROR' }],
  ])('refuses naming red checks for %s (#1399)', async (_label, context) => {
    const { mergeOption, pr, calls } = setup({ prState: 'merge', view: { statusCheckRollup: [context] } })
    expect((await refusal(mergeOption(pr))).message).toMatch(/checks.*failing/i)
    expect(calls('pr merge')).toEqual([])
  })

  it.each([
    ['pending checks', { statusCheckRollup: [{ __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: '' }] }, 'running'],
    ['a conflict', { mergeable: 'CONFLICTING' }, 'conflict'],
    ['a draft', { isDraft: true }, 'draft'],
    ['a PR that is no longer open', { state: 'MERGED' }, 'not open'],
  ] as [string, PrView, string][])('refuses naming %s', async (_label, view, word) => {
    const { mergeOption, pr, calls } = setup({ prState: 'merge', view })
    expect((await refusal(mergeOption(pr))).message).toContain(word)
    expect(calls('pr merge')).toEqual([])
  })

  it('refuses a story row, which names no pull request', async () => {
    const { mergeOption, story } = setup()
    expect((await refusal(mergeOption(story))).message).toContain('is not a pull request row')
  })
})

// docketship#4279: done-check posts `docketship/done-when` as pending with `untrusted body: <ref>` when the closing issue's author is not trusted (James's option 3: the authors stay untrusted).
// His Merge press is the review of such a PR; the merge lane, which has no human behind it, keeps refusing it.
describe('a PR whose only pending context is the untrusted-body done-when status (#4279)', () => {
  const untrusted = (description = 'untrusted body: #2720') => ({ __typename: 'StatusContext', context: 'docketship/done-when', state: 'PENDING', description, createdAt: '2026-11-26T10:00:00Z' })

  it('merges on James\'s Merge press at the head the page showed', async () => {
    const { mergeOption, pr, calls } = setup({ prState: 'merge', view: { statusCheckRollup: [...GREEN, untrusted()] } })
    await mergeOption(pr)
    expect(calls('pr merge')).toEqual([['pr', 'merge', '91', '--repo', REPO, '--squash', '--match-head-commit', HEAD]])
  })

  it('refuses the same PR in the merge lane, which has no human press behind it', async () => {
    const { mergeAtHead, calls } = setup({ prState: 'merge', view: { statusCheckRollup: [...GREEN, untrusted()] } })
    const error = await refusal(mergeAtHead({ repo: REPO, number: 91 }, HEAD))
    expect(error.message).toContain('checks still running')
    expect(calls('pr merge')).toEqual([])
  })

  it('refuses a press while another check is still running next to the untrusted-body status', async () => {
    const running = { __typename: 'CheckRun', name: 'ci', status: 'IN_PROGRESS', conclusion: '' }
    const { mergeOption, pr, calls } = setup({ prState: 'merge', view: { statusCheckRollup: [running, untrusted()] } })
    expect((await refusal(mergeOption(pr))).message).toContain('checks still running')
    expect(calls('pr merge')).toEqual([])
  })

  it('refuses a press while done-when is pending for any other reason', async () => {
    const { mergeOption, pr, calls } = setup({ prState: 'merge', view: { statusCheckRollup: [...GREEN, untrusted('running 2 items')] } })
    expect((await refusal(mergeOption(pr))).message).toContain('checks still running')
    expect(calls('pr merge')).toEqual([])
  })

  it('refuses a press when done-when failed', async () => {
    const failed = { ...untrusted(), state: 'FAILURE', description: 'item 1 failed' }
    const { mergeOption, pr, calls } = setup({ prState: 'merge', view: { statusCheckRollup: [...GREEN, failed] } })
    expect((await refusal(mergeOption(pr))).message).toMatch(/checks.*failing/i)
    expect(calls('pr merge')).toEqual([])
  })
})

describe('closing the issues a merge closes', () => {
  it('closes them, and reads each one back, when the PR base is not the default branch', async () => {
    const { mergeOption, pr, calls, readIssue } = setup({ prState: 'merge', defaultBranch: 'main', view: { baseRefName: 'develop' } })
    expect(await mergeOption(pr)).toEqual({ ok: true, closedIssues: [30] })
    const closes = calls('/issues/30').filter((call) => call.includes('PATCH'))
    expect(closes).toHaveLength(1)
    expect(closes[0]).toEqual(expect.arrayContaining(['api', `repos/${REPO}/issues/30`, '-X', 'PATCH', 'state=closed']))
    expect(readIssue.mock.calls).toEqual([[REPO, 30]])
  })

  // docketship#4857: no epic closes without a passed verify run, so the lane's own close skips a linked epic.
  it('leaves a linked epic open for its verify run, and closes the story beside it', async () => {
    const closingIssuesReferences = [{ number: 30, url: `https://github.com/${REPO}/issues/30` }, { number: 40, url: `https://github.com/${REPO}/issues/40` }]
    const { mergeOption, pr, calls, readIssue } = setup({ prState: 'merge', defaultBranch: 'main', view: { baseRefName: 'develop', closingIssuesReferences }, issueLabels: { 40: ['epic'] } })
    expect(await mergeOption(pr)).toEqual({ ok: true, closedIssues: [30] })
    expect(calls('state=closed').map((call) => call[1])).toEqual([`repos/${REPO}/issues/30`])
    expect(readIssue.mock.calls).toEqual([[REPO, 30]])
  })

  it('closes no linked issue whose labels it cannot read, and says which', async () => {
    const { mergeOption, pr, calls } = setup({ prState: 'merge', defaultBranch: 'main', view: { baseRefName: 'develop' }, issueLabels: { 30: null } })
    await expect(mergeOption(pr)).rejects.toThrow(/merged #91, but could not close acme\/[a-z-]+#30: gh: rate limited/)
    expect(calls('state=closed')).toEqual([])
  })

  it('leaves the closing to GitHub, and reads no issue back, when the base is the default branch', async () => {
    const { mergeOption, pr, calls, readIssue } = setup({ prState: 'merge', defaultBranch: 'develop', view: { baseRefName: 'develop' } })
    expect(await mergeOption(pr)).toEqual({ ok: true, closedIssues: [] })
    expect(calls('/issues/30')).toEqual([])
    expect(readIssue).not.toHaveBeenCalled()
  })
})

describe('mark-reviewed', () => {
  it('removes the needs-review label and posts one comment naming James', async () => {
    const { markReviewed, pr, calls } = setup({ view: { labels: NEEDS_REVIEW } })
    await markReviewed(pr)
    expect(calls('labels/needs-review')).toEqual([['api', `repos/${REPO}/issues/91/labels/needs-review`, '-X', 'DELETE']])
    const comments = calls('/comments')
    expect(comments).toHaveLength(1)
    expect(comments[0]?.join(' ')).toContain('James')
  })

  it('skips the label call when the PR does not carry the label, and still posts one comment', async () => {
    const { markReviewed, pr, calls } = setup({ view: { labels: [] } })
    await markReviewed(pr)
    expect(calls('labels/needs-review')).toEqual([])
    expect(calls('/comments')).toHaveLength(1)
  })

  it('posts no comment and records no review when the label removal fails', async () => {
    const { markReviewed, pr, calls, reviewed } = setup({ view: { labels: NEEDS_REVIEW }, labelRemoveError: 'HTTP 403' })
    await expect(markReviewed(pr)).rejects.toThrow('HTTP 403')
    expect(calls('/comments')).toEqual([])
    expect(reviewed.has(pr.id, HEAD)).toBe(false)
  })
})

describe('the review message of a PR row', () => {
  it('names the PR and its hold reason, not a story', () => {
    const { pr } = setup()
    const text = reviewMessage({ ...pr, holdReason: 'risk some; no CI' })
    expect(text).toContain(`https://github.com/${REPO}/pull/91`)
    expect(text).toContain('risk some; no CI')
    expect(text).not.toContain('Done when')
  })
})

// #363: Merge pins gh to the head sha the row showed, so a push between the render and the click cannot merge an unseen head.
describe('merge head sha', () => {
  it('passes the sha the caller names to gh pr merge as --match-head-commit', async () => {
    const { mergeOption, pr, calls } = setup({ prState: 'merge' })
    await mergeOption(pr, HEAD)
    expect(calls('pr merge')).toEqual([['pr', 'merge', '91', '--repo', REPO, '--squash', '--match-head-commit', HEAD]])
  })

  it('falls back to the sha on the stored row when the caller names none', async () => {
    const { mergeOption, pr, calls } = setup({ prState: 'merge' })
    await mergeOption(pr)
    expect(calls('pr merge')[0]).toContain(HEAD)
  })

  it('refuses "PR changed, review again", and merges nothing, when the head moved past the named sha', async () => {
    const { mergeOption, pr, calls } = setup({ prState: 'merge', view: { headRefOid: 'pushedlater' } })
    expect((await refusal(mergeOption(pr, HEAD))).message).toBe('PR changed, review again')
    expect(calls('pr merge')).toEqual([])
  })
})

// docketship#5139: a base that requires up-to-date branches refuses `gh pr merge` while the head is behind it. The press updates the branch and carries itself to the head that update makes.
const BEHIND = `Command failed: gh pr merge 91 --repo ${REPO} --squash --match-head-commit ${HEAD}\nX Pull request ${REPO}#91 is not mergeable: the head branch is not up to date with the base branch.`
const UPDATED = 'updatedsha'
const BASE_TIP = 'basetipsha'
const CI = (conclusion: string, status = 'COMPLETED') => ({ __typename: 'CheckRun', name: 'gate', status, conclusion })

interface Commit { parents: string[]; committer?: string; verified?: boolean }

function behindSetup(opts: { updateError?: string } = {}) {
  const snapshot = prSnapshot(REPO, 91, { title: 'feat: widgets', headSha: HEAD })
  const pr = targetFor(rowFeed({ issues: [issueFacts(REPO, 30, { title: 'A story' })], prs: [snapshot], policy: { [REPO]: { risk: 'low' } } }), PR)
  const view = {
    state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [] as { name: string }[], headRefOid: HEAD, baseRefName: 'develop', statusCheckRollup: [CI('SUCCESS')] as unknown[],
    closingIssuesReferences: [{ number: 30, url: `https://github.com/${REPO}/issues/30` }],
  }
  const world = {
    /** The heads GitHub refuses to merge as behind the base. */
    behind: new Set([HEAD]),
    mergeError: undefined as string | undefined,
    commits: new Map<string, Commit>([[UPDATED, { parents: [HEAD, BASE_TIP] }]]),
    /** `compare/<base>...<sha>`: `behind` means the base holds `sha`. */
    onBase: new Set([BASE_TIP]),
    now: new Date('2026-12-02T19:00:00Z'),
  }
  const ghCalls: string[][] = []
  const gh = fakeGitHub({
    run: (args): string => {
      ghCalls.push([...args])
      const line = args.join(' ')
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify(view)
      if (isMergeChecksRead([...args])) return mergeChecksResponse(view.headRefOid, view.statusCheckRollup)
      if (line === `repo view ${REPO} --json defaultBranchRef`) return JSON.stringify({ defaultBranchRef: { name: 'main' } })
      if (line === `api repos/${REPO}/rules/branches/develop?per_page=100`) return '[]'
      if (args[0] === 'pr' && args[1] === 'merge') {
        const head = args.at(-1) ?? ''
        if (world.behind.has(head)) throw new Error(BEHIND.replace(HEAD, head))
        if (world.mergeError !== undefined) throw new Error(world.mergeError)
        view.state = 'MERGED'
        return ''
      }
      if (args.includes(`repos/${REPO}/pulls/91/update-branch`)) {
        if (opts.updateError !== undefined) throw new Error(`Command failed: gh ${line}\ngh: ${opts.updateError} (HTTP 422)`)
        return '{}'
      }
      const sha = new RegExp(`^api repos/${REPO}/commits/(\\w+)$`).exec(line)?.[1]
      if (sha !== undefined) {
        const commit = world.commits.get(sha) ?? { parents: ['someothersha'] }
        return JSON.stringify({ parents: commit.parents.map((p) => ({ sha: p })), committer: { login: commit.committer ?? 'web-flow' }, commit: { verification: { verified: commit.verified ?? true } } })
      }
      const compared = new RegExp(`^api repos/${REPO}/compare/develop\\.\\.\\.(\\w+)\\?per_page=1$`).exec(line)?.[1]
      if (compared !== undefined) return JSON.stringify({ status: world.onBase.has(compared) ? 'behind' : 'diverged' })
      if (args[0] === 'api' && args.length === 2 && args[1] === `repos/${REPO}/issues/30`) return JSON.stringify({ labels: [], issue_dependencies_summary: { blocked_by: 0 } })
      if (args[0] === 'api' && args.includes('PATCH')) return '{}'
      throw new Error(`unexpected gh ${line}`)
    },
  })
  const saved = new Map<string, CarriedPress>()
  const store: PressStore = {
    all: async () => Object.fromEntries(saved),
    put: async (id, press) => void saved.set(id, press),
    drop: async (id) => void saved.delete(id),
  }
  const reviewed = new ReviewedStore(join(tmpDir('merge-pr-behind-'), 'reviewed.json'))
  const merger = createMerger({ gh, reviewed, presses: { store, now: () => world.now } })
  const merges = () => ghCalls.filter((c) => c[0] === 'pr' && c[1] === 'merge').map((c) => c.at(-1))
  const updates = () => ghCalls.filter((c) => c.join(' ').includes('/update-branch'))
  /** GitHub's update lands: the PR reads the new head, with its checks as given. */
  const land = (head = UPDATED, checks: unknown[] = [CI('', 'IN_PROGRESS')]) => {
    view.headRefOid = head
    view.statusCheckRollup = checks
  }
  return { ...merger, pr, view, world, ghCalls, saved, reviewed, merges, updates, land }
}

describe('a Merge press on a PR behind a base that requires up-to-date branches (#5139)', () => {
  it('updates the branch from the shown head and answers without gh\'s Command failed text', async () => {
    const { mergeOption, pr, updates, saved } = behindSetup()
    expect(await mergeOption(pr, HEAD)).toEqual({ ok: true, closedIssues: [], updating: true })
    expect(updates()).toEqual([['api', '-X', 'PUT', `repos/${REPO}/pulls/91/update-branch`, '-f', `expected_head_sha=${HEAD}`]])
    expect(saved.get(PR)).toMatchObject({ head: HEAD, updated: null, base: 'develop', checks: ['gate'] })
  })

  it('merges the updated head once its checks pass, with no second press', async () => {
    const { mergeOption, finishPresses, pr, view, land, merges, saved, reviewed } = behindSetup()
    await mergeOption(pr, HEAD)
    // GitHub has not made the new head yet.
    expect(await finishPresses()).toMatchObject([{ id: PR, outcome: 'waiting' }])
    land()
    expect(await finishPresses()).toMatchObject([{ id: PR, outcome: 'waiting' }])
    expect(reviewed.has(PR, UPDATED)).toBe(true)
    expect(merges()).toEqual([HEAD])
    view.statusCheckRollup = [CI('SUCCESS')]
    expect(await finishPresses()).toEqual([{ id: PR, outcome: 'merged' }])
    expect(merges()).toEqual([HEAD, UPDATED])
    expect(saved.size).toBe(0)
    expect(await finishPresses()).toEqual([])
  })

  it('waits while a check the pressed head had is not on the updated head yet', async () => {
    const { mergeOption, finishPresses, pr, land, merges } = behindSetup()
    await mergeOption(pr, HEAD)
    land(UPDATED, [{ __typename: 'StatusContext', context: 'other', state: 'SUCCESS' }])
    expect(await finishPresses()).toMatchObject([{ id: PR, outcome: 'waiting' }])
    expect(merges()).toEqual([HEAD])
  })

  it('waits while GitHub still holds the merge for a required check', async () => {
    const { mergeOption, finishPresses, pr, land, world, saved } = behindSetup()
    await mergeOption(pr, HEAD)
    land(UPDATED, [CI('SUCCESS')])
    world.mergeError = `X Pull request ${REPO}#91 is not mergeable: the base branch policy prohibits the merge.`
    expect(await finishPresses()).toMatchObject([{ id: PR, outcome: 'waiting' }])
    expect(saved.size).toBe(1)
  })

  it('updates again, from the updated head, when the base moved before the merge', async () => {
    const { mergeOption, finishPresses, pr, land, world, updates, saved } = behindSetup()
    await mergeOption(pr, HEAD)
    land(UPDATED, [CI('SUCCESS')])
    world.behind.add(UPDATED)
    expect(await finishPresses()).toEqual([{ id: PR, outcome: 'updating' }])
    expect(updates().map((c) => c.at(-1))).toEqual([`expected_head_sha=${HEAD}`, `expected_head_sha=${UPDATED}`])
    expect(saved.get(PR)).toMatchObject({ head: UPDATED, updated: null, checks: ['gate'] })
    world.commits.set('secondupdate', { parents: [UPDATED, BASE_TIP] })
    land('secondupdate', [CI('SUCCESS')])
    expect(await finishPresses()).toEqual([{ id: PR, outcome: 'merged' }])
  })

  it.each([
    ['a pushed commit in place of the update', { parents: [HEAD] }],
    ['a commit pushed before the update landed', { parents: ['pushedsha', BASE_TIP] }],
    ['a merge made outside GitHub', { parents: [HEAD, BASE_TIP], committer: 'someone' }],
    ['an unsigned merge', { parents: [HEAD, BASE_TIP], verified: false }],
    ['a merge of a branch other than the base', { parents: [HEAD, 'sidebranchsha'] }],
  ] as [string, Commit][])('does not merge a head that is %s', async (_label, commit) => {
    const { mergeOption, finishPresses, pr, land, world, merges, saved, reviewed } = behindSetup()
    await mergeOption(pr, HEAD)
    world.commits.set('foreignsha', commit)
    land('foreignsha', [CI('SUCCESS')])
    expect(await finishPresses()).toMatchObject([{ id: PR, outcome: 'dropped' }])
    expect(merges()).toEqual([HEAD])
    expect(reviewed.has(PR, 'foreignsha')).toBe(false)
    expect(saved.size).toBe(0)
  })

  it('does not merge a commit pushed on top of the updated head', async () => {
    const { mergeOption, finishPresses, pr, land, merges, saved } = behindSetup()
    await mergeOption(pr, HEAD)
    land()
    await finishPresses()
    land('pushedontop', [CI('SUCCESS')])
    expect(await finishPresses()).toMatchObject([{ id: PR, outcome: 'dropped' }])
    expect(merges()).toEqual([HEAD])
    expect(saved.size).toBe(0)
  })

  it.each([
    ['a check fails on the updated head', (s: ReturnType<typeof behindSetup>) => { s.view.statusCheckRollup = [CI('FAILURE')] }, /checks failing/],
    ['the PR gains the needs-review label', (s: ReturnType<typeof behindSetup>) => { s.view.labels = NEEDS_REVIEW }, /needs-review/],
    ['the PR is retargeted', (s: ReturnType<typeof behindSetup>) => { s.view.baseRefName = 'main' }, /base/],
    ['the PR is closed', (s: ReturnType<typeof behindSetup>) => { s.view.state = 'CLOSED' }, /closed/],
    ['six hours pass', (s: ReturnType<typeof behindSetup>) => { s.world.now = new Date('2026-12-03T01:00:01Z') }, /6 hours/],
  ] as const)('ends the carried press when %s', async (_label, change, reason) => {
    const s = behindSetup()
    await s.mergeOption(s.pr, HEAD)
    s.land(UPDATED, [CI('SUCCESS')])
    change(s)
    const [outcome] = await s.finishPresses()
    expect(outcome?.outcome).toBe('dropped')
    expect(outcome?.reason).toMatch(reason)
    expect(s.merges()).toEqual([HEAD])
    expect(s.saved.size).toBe(0)
  })

  it('keeps the press when a read fails, and merges on the next pass', async () => {
    const { mergeOption, finishPresses, pr, land, world, saved } = behindSetup()
    await mergeOption(pr, HEAD)
    land(UPDATED, [CI('SUCCESS')])
    const commits = world.commits
    world.commits = { get: () => { throw new Error('gh: rate limited') } } as unknown as Map<string, Commit>
    expect(await finishPresses()).toMatchObject([{ id: PR, outcome: 'waiting', reason: expect.stringContaining('rate limited') }])
    expect(saved.size).toBe(1)
    world.commits = commits
    expect(await finishPresses()).toEqual([{ id: PR, outcome: 'merged' }])
  })

  it('names the conflict and the base branch when update-branch reports a conflict, and carries nothing', async () => {
    const { mergeOption, pr, saved } = behindSetup({ updateError: 'merge conflict between base and head' })
    const error = await refusal(mergeOption(pr, HEAD))
    expect(error.message).toMatch(/conflict/)
    expect(error.message).toContain('develop')
    expect(error.message).not.toContain('Command failed')
    expect(saved.size).toBe(0)
  })

  it('answers any other update-branch refusal with GitHub\'s own line, as retryable', async () => {
    const { mergeOption, pr, saved } = behindSetup({ updateError: 'Resource not accessible by integration' })
    const error = await refusal(mergeOption(pr, HEAD))
    expect(error.message).toContain('Resource not accessible by integration')
    expect(error.message).not.toContain('Command failed')
    expect(error.retryable).toBe(true)
    expect(saved.size).toBe(0)
  })

  it('saves no press for the merge lane, whose own update is retried by the lane (docketship#5143)', async () => {
    const { mergeAtHead, updates, saved } = behindSetup()
    await expect(mergeAtHead({ repo: REPO, number: 91 }, HEAD)).rejects.toThrow('GitHub is updating its branch')
    expect(updates()).toHaveLength(1)
    expect(saved.size).toBe(0)
  })
})
