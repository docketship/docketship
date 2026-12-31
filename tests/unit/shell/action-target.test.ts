// #315 stage 3, commit 2: `actionTargetOfRow` builds the `ActionTarget` the action performers read from a core row, the snapshots the core read, and the
// registry project. Every field comes from one of those; none comes from the option store.
import { describe, expect, it } from 'vitest'
import { DEFAULT_REPO_POLICY, type EnvSnapshot, type Facts, type GithubSnapshot, type IssueFacts, type PolicySnapshot, type PrSnapshot, type Row, type RowState } from '../../../src/core/model.js'
import { actionTargetOfRow } from '../../../packages/hub/src/rows/action-target.js'
import { worktreeNames } from '../../../src/launch/worktree.js'

const REPO = 'Acme/Widgets'
const PROJECT = '/work/widgets'

const issue = (n: number, over: Partial<IssueFacts> = {}): IssueFacts => ({
  key: `story:${REPO}#${n}`, repo: REPO, number: n, kind: 'story', title: `Story ${n}`, url: `https://github.com/${REPO}/issues/${n}`, state: 'open', stateReason: null,
  createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-08T00:00:00Z', closedAt: null, labels: [], marker: null, blockedBy: [], markerRefs: [],
  hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [], children: [], epic: null, dataFindings: [], closingPrs: [], ...over,
})

const pr = (n: number, over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  key: `pr:${REPO}#${n}`, repo: REPO, number: n, title: `PR ${n}`, url: `https://github.com/${REPO}/pull/${n}`, isDraft: false, checks: 'success', mergeable: 'MERGEABLE',
  reviewDecision: null, headRef: `story/${n}-x`, baseRef: 'develop', headSha: 'abc1234', labels: [], createdAt: '2026-10-07T00:00:00Z', body: '', files: [], filesTruncated: false,
  closes: [], reviewedSha: null, ...over,
})

const env: EnvSnapshot = { key: `env:${REPO}@develop`, repo: REPO, branch: 'develop', sha: 'deadbeefcafe', checks: 'failure' }

const github = (over: Partial<GithubSnapshot> = {}): GithubSnapshot => ({ issues: [], prs: [], envs: [], problem: null, ...over })

const row = (key: string, kind: Row['kind'], facts: Facts, over: Partial<Row> = {}): Row => {
  const state: RowState = { kind: 'idle', facts, t3: 'ok' }
  return {
    key, kind, repo: REPO, title: key, url: `https://github.com/${REPO}/x`, state,
    presentation: { section: 'ready', label: 'Ready', actions: [] },
    annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false },
    hidden: false, ...over,
  }
}

const ctx = (gh: GithubSnapshot, ladderIdOf?: (repo: string, number: number) => string | null) => ({ project: PROJECT, github: gh, ...(ladderIdOf === undefined ? {} : { ladderIdOf }) })

describe('actionTargetOfRow for a story', () => {
  const epic = issue(1, { key: `epic:${REPO}#1`, kind: 'epic', title: 'EPIC: widgets', url: `https://github.com/${REPO}/issues/1` })

  it('story #718: carries the issue drafting problems as lint, and leaves lint out when there are none', () => {
    const flagged = issue(7, { lint: ['Done when is a bold line ("**Done when**" on line 3), not a "## Done when" heading'] })
    const clean = issue(8)
    const flaggedTarget = actionTargetOfRow(row(flagged.key, 'story', { kind: 'ready' }, { url: flagged.url }), ctx(github({ issues: [flagged] })))
    const cleanTarget = actionTargetOfRow(row(clean.key, 'story', { kind: 'ready' }, { url: clean.url }), ctx(github({ issues: [clean] })))
    expect(flaggedTarget.lint).toEqual(flagged.lint)
    expect(cleanTarget).not.toHaveProperty('lint')
  })

  it('docketship#1515: carries reproPosted only when the issue says a **Repro:** comment exists', () => {
    const posted = issue(9, { labels: ['defect'], reproPosted: true })
    const missing = issue(10, { labels: ['defect'], reproPosted: false })
    const target = (i: IssueFacts) => actionTargetOfRow(row(i.key, 'story', { kind: 'ready' }, { url: i.url }), ctx(github({ issues: [i] })))
    expect(target(posted).reproPosted).toBe(true)
    expect(target(missing)).not.toHaveProperty('reproPosted')
  })

  it('takes id, project, title, url, rung and kind from the row, and its epic as parentId and epicUrl', () => {
    const story = issue(5, { epic: epic.key, title: 'Login retry' })
    const target = actionTargetOfRow(row(story.key, 'story', { kind: 'ready' }, { title: 'Login retry', url: story.url }), ctx(github({ issues: [epic, story] })))
    expect(target).toMatchObject({
      id: `${REPO}#5`, project: PROJECT, rung: 'story', kind: 'story', title: 'Login retry', url: story.url, status: 'ready',
      parentId: `${REPO}#1`, epicUrl: epic.url,
    })
  })

  it('reads the project from the registry path, and falls back to the repo when no project tracks it', () => {
    const story = issue(5)
    expect(actionTargetOfRow(row(story.key, 'story', { kind: 'ready' }), { project: '', github: github({ issues: [story] }) }).project).toBe(REPO)
  })

  it('names the ladder id the provider gives, and falls back to the issue number when it gives none', () => {
    const story = issue(7)
    const r = row(story.key, 'story', { kind: 'ready' }, { title: 'Story 7', url: story.url })
    const named = actionTargetOfRow(r, ctx(github({ issues: [story] }), (repo, n) => (repo === REPO && n === 7 ? 'E1-7' : null)))
    expect(named.ladderId).toBe('E1-7')
    expect(worktreeNames(named)).toEqual({ dirName: 'e1-7-story-7', branch: 'story/E1-7-story-7' })
    const bare = actionTargetOfRow(r, ctx(github({ issues: [story] }), () => null))
    expect(bare.ladderId).toBe('7')
    expect(worktreeNames(bare).branch).toBe('story/7-story-7')
    expect(actionTargetOfRow(r, ctx(github({ issues: [story] }))).ladderId).toBe('7')
  })

  it('lists the open blocked_by blockers as ids in the issue repo casing, and leaves closed ones out (#954)', () => {
    const blocker = issue(3)
    const story = issue(5, {
      blockedBy: [{ ref: 'acme/widgets#3', state: 'open' }, { ref: 'other/repo#8', state: 'open' }, { ref: 'acme/widgets#2', state: 'closed' }],
    })
    const target = actionTargetOfRow(row(story.key, 'story', { kind: 'ready' }), ctx(github({ issues: [blocker, story] })))
    expect(target.blockedBy).toEqual([`${REPO}#3`, 'other/repo#8'])
  })

  it('docketship#1943: lists the open refs of a blocked marker beside the open blocked_by blockers, once each', () => {
    const story = issue(5, {
      marker: { status: 'blocked', rawStatus: 'blocked', reason: 'waiting on two stories', refs: ['other/repo#8', 'acme/widgets#9', 'acme/widgets#2'], until: null, confirmedAt: null },
      blockedBy: [{ ref: 'acme/widgets#3', state: 'open' }, { ref: 'other/repo#8', state: 'open' }],
      markerRefs: [{ ref: 'other/repo#8', state: 'open' }, { ref: 'acme/widgets#9', state: 'open' }, { ref: 'acme/widgets#2', state: 'closed' }],
    })
    const target = actionTargetOfRow(row(story.key, 'story', { kind: 'ready' }), ctx(github({ issues: [story] })))
    expect(target.blockedBy).toEqual(['acme/widgets#3', 'other/repo#8', 'acme/widgets#9'])
  })

  it('reads stale from the annotation, and the other statuses from the disposition', () => {
    const story = issue(5)
    const statusOf = (facts: Facts, stale = false) =>
      actionTargetOfRow(row(story.key, 'story', facts, { annotations: { snoozed: null, goalMissed: false, stale: stale ? { since: '2026-10-01T00:00:00Z' } : null, new: false, inReviewHidden: false } }), ctx(github({ issues: [story] }))).status
    expect(statusOf({ kind: 'ready' })).toBe('ready')
    expect(statusOf({ kind: 'ready' }, true)).toBe('stale')
    expect(statusOf({ kind: 'blocked', refs: ['acme/widgets#4'] })).toBe('blocked')
    expect(statusOf({ kind: 'needs-owner', need: 'answer', detail: 'which one?' })).toBe('needs-input')
    expect(statusOf({ kind: 'needs-owner', need: 'approve', detail: 'approve?' })).toBe('needs-input')
    expect(statusOf({ kind: 'deferred', until: '2026-11-01' })).toBe('deferred')
    expect(statusOf({ kind: 'held', why: { code: 'on-hold-label' } })).toBe('blocked')
    expect(statusOf({ kind: 'in-review', prs: [] })).toBe('active')
    expect(statusOf({ kind: 'closed', how: 'done', reviewItems: [] })).toBe('done')
    expect(statusOf({ kind: 'closed', how: 'dropped', reviewItems: [] })).toBe('dropped')
  })

  it('collects the open questions, the answer detail first, without repeating one', () => {
    const story = issue(5, { parked: ['Which column?'], questions: ['Which column?', 'Keep the old route?'] })
    const answer = actionTargetOfRow(row(story.key, 'story', { kind: 'needs-owner', need: 'answer', detail: 'Which column?' }), ctx(github({ issues: [story] })))
    expect(answer.questions).toEqual(['Which column?', 'Keep the old route?'])
    const marker = issue(6, { marker: { status: 'needs-input', rawStatus: 'needs-input', reason: 'Pick a plan', until: null, confirmedAt: null }, parked: [] })
    const asked = actionTargetOfRow(row(marker.key, 'story', { kind: 'needs-owner', need: 'answer', detail: 'Pick a plan' }), ctx(github({ issues: [marker] })))
    expect(asked.questions).toEqual(['Pick a plan'])
    const none = actionTargetOfRow(row(story.key, 'story', { kind: 'ready' }), ctx(github({ issues: [issue(5)] })))
    expect(none.questions).toBeUndefined()
  })

  it('carries a blocked marker reason, else the blocker refs, as blockedReason', () => {
    const marked = issue(5, { marker: { status: 'blocked', rawStatus: 'blocked', reason: 'waiting on legal', until: null, confirmedAt: null } })
    expect(actionTargetOfRow(row(marked.key, 'story', { kind: 'held', why: { code: 'marker', text: 'waiting on legal' } }), ctx(github({ issues: [marked] }))).blockedReason).toBe('waiting on legal')
    const waiting = issue(6)
    expect(actionTargetOfRow(row(waiting.key, 'story', { kind: 'blocked', refs: ['acme/widgets#4', 'acme/widgets#9'] }), ctx(github({ issues: [waiting] }))).blockedReason).toBe('after acme/widgets#4, acme/widgets#9')
    expect(actionTargetOfRow(row(waiting.key, 'story', { kind: 'ready' }), ctx(github({ issues: [waiting] }))).blockedReason).toBeUndefined()
  })

  it('links the open closing PR as prUrl and prNumber', () => {
    const story = issue(5, { closingPrs: [{ repo: REPO, number: 12, url: `https://github.com/${REPO}/pull/12` }] })
    const target = actionTargetOfRow(row(story.key, 'story', { kind: 'in-review', prs: story.closingPrs }), ctx(github({ issues: [story] })))
    expect(target.prUrl).toBe(`https://github.com/${REPO}/pull/12`)
    expect(target.prNumber).toBe(12)
  })

  it('builds an epic with rung epic, no parent and no kind', () => {
    const target = actionTargetOfRow(row(epic.key, 'epic', { kind: 'ready' }, { title: 'EPIC: widgets', url: epic.url }), ctx(github({ issues: [epic] }), () => 'WID'))
    expect(target).toMatchObject({ id: `${REPO}#1`, rung: 'epic', parentId: null, ladderId: 'WID', url: epic.url })
    expect(target.kind).toBeUndefined()
  })

  it('builds from the row alone when the snapshots hold no issue for it', () => {
    const target = actionTargetOfRow(row(`story:${REPO}#9`, 'story', { kind: 'ready' }, { title: 'Story 9', url: 'https://github.com/Acme/Widgets/issues/9' }), ctx(github()))
    expect(target).toMatchObject({ id: `${REPO}#9`, rung: 'story', title: 'Story 9', parentId: null, status: 'ready' })
  })
})

describe('actionTargetOfRow nearbyPrs for a story (#538)', () => {
  const epic = issue(1, { key: `epic:${REPO}#1`, kind: 'epic', title: 'EPIC: widgets' })
  const target = (story: IssueFacts, others: IssueFacts[], prs: PrSnapshot[]) =>
    actionTargetOfRow(row(story.key, 'story', { kind: 'ready' }), ctx(github({ issues: [epic, story, ...others], prs })))

  it('lists an open PR that closes the story, with draft, conflicting and base branch', () => {
    const story = issue(5, { epic: epic.key })
    const nearby = target(story, [], [pr(9, { closes: [story.key], isDraft: true, mergeable: 'CONFLICTING', baseRef: 'develop', headRef: 'story/5-x' })]).nearbyPrs
    expect(nearby).toEqual([
      { id: `${REPO}#9`, title: 'PR 9', baseRef: 'develop', headRef: 'story/5-x', draft: true, conflicting: true, relation: 'names-story', closes: [`${REPO}#5`] },
    ])
  })

  it('lists a PR whose body or title names the story without closing it', () => {
    const story = issue(5)
    const nearby = target(story, [], [pr(9, { body: 'Refs #5 for the retry', mergeable: 'MERGEABLE' }), pr(10, { body: 'Closes #55' })]).nearbyPrs
    expect(nearby?.map((p) => p.id)).toEqual([`${REPO}#9`])
    expect(nearby?.[0]).toMatchObject({ relation: 'names-story', draft: false, conflicting: false })
  })

  it('lists the PR that closes a story the row waits on (blocked_by)', () => {
    const dep = issue(4)
    const story = issue(5, { blockedBy: [{ ref: 'acme/widgets#4', state: 'open' }] })
    const nearby = target(story, [dep], [pr(12, { closes: [dep.key], baseRef: 'develop' })]).nearbyPrs
    expect(nearby).toMatchObject([{ id: `${REPO}#12`, relation: 'after', closes: [`${REPO}#4`] }])
  })

  it('lists the PRs of the epic siblings, and no PR of another epic or of a story with no epic', () => {
    const story = issue(5, { epic: epic.key })
    const sibling = issue(6, { epic: epic.key })
    const outsider = issue(7)
    const nearby = target(story, [sibling, outsider], [pr(20, { closes: [sibling.key] }), pr(21, { closes: [outsider.key] })]).nearbyPrs
    expect(nearby).toMatchObject([{ id: `${REPO}#20`, relation: 'sibling', closes: [`${REPO}#6`] }])
  })

  it('lists a PR once, under the strongest relation, and orders names-story, after, sibling', () => {
    const dep = issue(4, { epic: epic.key })
    const sibling = issue(6, { epic: epic.key })
    const story = issue(5, { epic: epic.key, blockedBy: [{ ref: 'acme/widgets#4', state: 'open' }] })
    const nearby = target(story, [dep, sibling], [pr(30, { closes: [sibling.key] }), pr(31, { closes: [dep.key] }), pr(32, { closes: [story.key, dep.key] })]).nearbyPrs
    expect(nearby?.map((p) => [p.id, p.relation])).toEqual([[`${REPO}#32`, 'names-story'], [`${REPO}#31`, 'after'], [`${REPO}#30`, 'sibling']])
  })

  it('is an empty list, not absent, when nothing is open around the story', () => {
    expect(target(issue(5), [], []).nearbyPrs).toEqual([])
  })
})

describe('actionTargetOfRow for a PR', () => {
  it('carries the branches, checks, merge state and review decision of the snapshot, and the number the Fix thread names', () => {
    const snapshot = pr(9, { isDraft: true, checks: 'failure', mergeable: 'CONFLICTING', reviewDecision: 'CHANGES_REQUESTED', headRef: 'story/9-fix', baseRef: 'main' })
    const target = actionTargetOfRow(row(snapshot.key, 'pr', { kind: 'red', why: ['checks'] }, { title: 'PR 9', url: snapshot.url }), ctx(github({ prs: [snapshot] })))
    expect(target).toMatchObject({
      id: snapshot.key, kind: 'pr', rung: 'story', project: PROJECT, title: 'PR 9', url: snapshot.url, prUrl: snapshot.url, prNumber: 9,
      headRef: 'story/9-fix', baseRef: 'main', checks: 'failure', isDraft: true, mergeable: 'CONFLICTING', reviewDecision: 'CHANGES_REQUESTED', prState: 'fix',
    })
    expect(target.ladderId).toBeUndefined()
  })

  it('reads prState and holdReason from the PR facts', () => {
    const snapshot = pr(9)
    const of = (facts: Facts) => actionTargetOfRow(row(snapshot.key, 'pr', facts), ctx(github({ prs: [snapshot] })))
    expect(of({ kind: 'draft' }).prState).toBe('draft')
    expect(of({ kind: 'checking' }).prState).toBe('checks')
    expect(of({ kind: 'auto', mergesAt: '2026-10-10T00:00:00Z' }).prState).toBe('auto')
    expect(of({ kind: 'mergeable' }).prState).toBe('merge')
    const held = of({ kind: 'needs-review', holds: ['needs-review label', 'risk some'] })
    expect(held.prState).toBe('review')
    expect(held.holdReason).toBe('needs-review label; risk some')
    expect(of({ kind: 'mergeable' }).holdReason).toBeUndefined()
  })

  // docketship#2349: a PR in an `ai-review` repo carries the standard its review thread works to.
  it('carries the review procedure and required levels for a PR in an ai-review repo, and nothing for any other repo', () => {
    const snapshot = pr(9)
    const holds = { kind: 'needs-review' as const, holds: ['ai review pending'] }
    const reviewing: PolicySnapshot = { repos: { [REPO.toLowerCase()]: { ...DEFAULT_REPO_POLICY, afterPr: 'ai-review', reviewStandard: { procedure: 'adversarial', required: ['critical', 'high'] } } } }
    const plain: PolicySnapshot = { repos: { [REPO.toLowerCase()]: { ...DEFAULT_REPO_POLICY } } }
    const of = (policy: PolicySnapshot) => actionTargetOfRow(row(snapshot.key, 'pr', holds), { ...ctx(github({ prs: [snapshot] })), policy })
    expect(of(reviewing).aiReview).toEqual({ procedure: 'adversarial', levels: ['critical', 'high'] })
    expect(of(plain).aiReview).toBeUndefined()
  })

  // docketship#4303: a red PR whose failing checks are process checks that include `moscow-review` gets the MoSCoW review brief.
  it('flags a red PR that fails moscow-review among process checks, and no other PR', () => {
    const failing = (...names: string[]) => names.map((name) => ({ name, signature: 'FAILURE' }))
    const policy: PolicySnapshot = { repos: { [REPO.toLowerCase()]: { ...DEFAULT_REPO_POLICY } } }
    const of = (names: string[], why: Array<'checks' | 'conflict'> = ['checks']) => {
      const snapshot = pr(9, { checks: 'failure', failingChecks: failing(...names) })
      return actionTargetOfRow(row(snapshot.key, 'pr', { kind: 'red', why }), { ...ctx(github({ prs: [snapshot] })), policy })
    }
    expect(of(['moscow-review']).moscowReview).toBe(true)
    expect(of(['moscow-review', 'hygiene']).moscowReview).toBe(true)
    expect(of(['moscow-review', 'test']).moscowReview).toBeUndefined()
    expect(of(['moscow-review'], ['checks', 'conflict']).moscowReview).toBeUndefined()
    expect(of(['hygiene']).moscowReview).toBeUndefined()
  })

  // docketship#2433: the Fix thread's brief lists the required findings open at the head sha.
  it('carries the open required findings of the review at the head sha for a PR in an ai-review repo, and nothing for a cleared review or another repo', () => {
    const review = (sha: string, findings: Array<{ id: string; level: string; title: string; disposition?: { kind: 'fixed' } }>) => ({ procedure: 'moscow', sha, findings })
    const reviewing: PolicySnapshot = { repos: { [REPO.toLowerCase()]: { ...DEFAULT_REPO_POLICY, afterPr: 'ai-review', reviewStandard: { procedure: 'moscow', required: ['M', 'S'] } } } }
    const plain: PolicySnapshot = { repos: { [REPO.toLowerCase()]: { ...DEFAULT_REPO_POLICY } } }
    const holds = { kind: 'needs-review' as const, holds: ['ai review: 2 findings open (M, S)'] }
    const open = pr(9, { headSha: 'sha-9', review: review('sha-9', [{ id: 'f1', level: 'M', title: 'a' }, { id: 'f2', level: 'C', title: 'b' }, { id: 'f3', level: 'S', title: 'c' }]) })
    const of = (snapshot: typeof open, policy: PolicySnapshot) => actionTargetOfRow(row(snapshot.key, 'pr', holds), { ...ctx(github({ prs: [snapshot] })), policy })
    expect(of(open, reviewing).aiFindings).toEqual({ procedure: 'moscow', levels: ['M', 'S'], open: [{ id: 'f1', level: 'M', title: 'a' }, { id: 'f3', level: 'S', title: 'c' }] })
    expect(of(open, plain).aiFindings).toBeUndefined()
    const cleared = pr(9, { headSha: 'sha-9', review: review('sha-9', [{ id: 'f1', level: 'M', title: 'a', disposition: { kind: 'fixed' } }]) })
    expect(of(cleared, reviewing).aiFindings).toBeUndefined()
  })

  it('lists the stories it closes with the titles the issue snapshots hold', () => {
    const closed = issue(5, { title: 'Login retry' })
    const snapshot = pr(9, { closes: [closed.key, `story:${REPO}#6`] })
    const target = actionTargetOfRow(row(snapshot.key, 'pr', { kind: 'mergeable' }), ctx(github({ issues: [closed], prs: [snapshot] })))
    expect(target.closes).toEqual([{ id: `${REPO}#5`, title: 'Login retry' }, { id: `${REPO}#6`, title: `${REPO}#6` }])
  })

  it('builds from the row alone when the snapshots hold no PR for it', () => {
    const target = actionTargetOfRow(row(`pr:${REPO}#9`, 'pr', { kind: 'mergeable' }, { title: 'PR 9', url: `https://github.com/${REPO}/pull/9` }), ctx(github()))
    expect(target).toMatchObject({ id: `pr:${REPO}#9`, kind: 'pr', url: `https://github.com/${REPO}/pull/9`, prNumber: 9, prState: 'merge' })
    expect(target.headRef).toBeUndefined()
  })
})

describe('actionTargetOfRow for an env', () => {
  it('carries the red head branch, sha and checks', () => {
    const target = actionTargetOfRow(row(env.key, 'env', { kind: 'env-red', branch: 'develop', sha: 'deadbeefcafe' }, { title: 'develop is red', url: '' }), ctx(github({ envs: [env] })))
    expect(target).toMatchObject({ id: env.key, kind: 'env', rung: 'story', project: PROJECT, branch: 'develop', sha: 'deadbeefcafe', checks: 'failure' })
  })
})

// docketship#425: a pushed branch's row is a branch, not a story: no ladder id, no issue number, no epic.
describe('actionTargetOfRow for a pushed branch with no PR', () => {
  it('carries the branch and its head sha, and reads as no story', () => {
    const key = `branch:${REPO}@study/six-folders`
    const snapshot = { key, repo: REPO, branch: 'study/six-folders', sha: 'cafebabe1234', author: 'reviewer-one', lastCommitAt: '2026-12-17T10:00:00Z', ahead: 94, url: `https://github.com/${REPO}/tree/study/six-folders` }
    const target = actionTargetOfRow(row(key, 'branch', { kind: 'branch-no-pr', author: 'reviewer-one', commits: 94, lastPushAt: '2026-12-17T10:00:00Z' }, { title: 'study/six-folders', url: snapshot.url }), ctx({ ...github(), branches: [snapshot] }))
    expect(target).toMatchObject({ id: key, kind: 'env', rung: 'story', project: PROJECT, parentId: null, blockedBy: [], branch: 'study/six-folders', sha: 'cafebabe1234', url: snapshot.url })
    expect(target.ladderId).toBeUndefined()
  })
})

describe('actionTargetOfRow mergeVerdict (#818)', () => {
  const policy: PolicySnapshot = { repos: { [REPO.toLowerCase()]: { ...DEFAULT_REPO_POLICY, risk: 'low', mergeHold: { hold: [], holdPaths: ['infra/**'], labels: [] } } } }
  const withPolicy = (gh: GithubSnapshot) => ({ ...ctx(gh), policy })
  const story = issue(5)

  it('reads held with the reason for the story\'s own PR that touches a held path', () => {
    const own = pr(9, { closes: [story.key], files: ['infra/x.ts'] })
    const target = actionTargetOfRow(row(story.key, 'story', { kind: 'in-review', prs: [] }), withPolicy(github({ issues: [story], prs: [own] })))
    expect(target.mergeVerdict).toBe('held (touches infra/**)')
  })

  it('reads allowed for the story\'s own PR when no hold applies', () => {
    const own = pr(9, { closes: [story.key], files: ['src/x.ts'] })
    const target = actionTargetOfRow(row(story.key, 'story', { kind: 'in-review', prs: [] }), withPolicy(github({ issues: [story], prs: [own] })))
    expect(target.mergeVerdict).toBe('allowed')
  })

  it('reads a PR row\'s own verdict', () => {
    const own = pr(9, { files: ['infra/x.ts'] })
    const target = actionTargetOfRow(row(own.key, 'pr', { kind: 'needs-review', holds: ['touches infra/**'] }), withPolicy(github({ prs: [own] })))
    expect(target.mergeVerdict).toBe('held (touches infra/**)')
  })

  it('names no verdict for a story with no PR, with two PRs naming it, or when the context reads no policy', () => {
    const a = pr(9, { closes: [story.key] })
    const b = pr(10, { closes: [story.key] })
    expect(actionTargetOfRow(row(story.key, 'story', { kind: 'ready' }), withPolicy(github({ issues: [story] }))).mergeVerdict).toBeUndefined()
    expect(actionTargetOfRow(row(story.key, 'story', { kind: 'ready' }), withPolicy(github({ issues: [story], prs: [a, b] }))).mergeVerdict).toBeUndefined()
    expect(actionTargetOfRow(row(story.key, 'story', { kind: 'ready' }), ctx(github({ issues: [story], prs: [a] }))).mergeVerdict).toBeUndefined()
  })
})
