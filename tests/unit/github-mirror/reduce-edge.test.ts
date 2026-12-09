// #1133: the pure edge reducers for comments, sub-issues and dependencies. No store, no clock.
import { describe, expect, it } from 'vitest'
import { applyCommentEvent, applyDependencyEvent, applySubIssueEvent } from '../../../src/github-mirror/reduce-edge.js'
import type { MirrorIssue, WebhookEvent } from '../../../src/github-mirror/types.js'

const REPO = 'acme/app'

function held(number: number, over: Partial<MirrorIssue> = {}): MirrorIssue {
  return {
    number,
    title: `Issue ${number}`,
    state: 'open',
    stateReason: null,
    body: 'body',
    url: `https://github.com/${REPO}/issues/${number}`,
    updatedAt: '2026-10-29T11:00:00Z',
    labels: [{ name: 'ready', color: '0e8a16' }],
    comments: [{ id: 1, body: 'a comment' }],
    ...over,
  }
}

function ref(number: number, over: Record<string, unknown> = {}) {
  return { number, repository: { full_name: REPO }, ...over }
}

function event(name: string, action: string, payload: Record<string, unknown>): WebhookEvent {
  return { id: 'd-1', repo: REPO, event: name, action, payload }
}

function comment(action: string, issue: number, over: Record<string, unknown> = {}) {
  return event('issue_comment', action, {
    action,
    issue: ref(issue, { updated_at: '2026-10-29T12:00:00Z' }),
    comment: { id: 2, body: 'new comment', created_at: '2026-10-29T12:00:00Z', user: { login: 'example-owner' }, ...over },
  })
}

describe('applyCommentEvent (#1133)', () => {
  it('appends a created comment and stamps the updated time', () => {
    const after = applyCommentEvent([held(1)], comment('created', 1))

    expect(after?.changed).toEqual([1])
    expect(after?.removed).toEqual([])
    expect(after?.needsBackfill).toBe(false)
    expect(after?.issues[0]?.comments).toEqual([
      { id: 1, body: 'a comment' },
      { id: 2, body: 'new comment', createdAt: '2026-10-29T12:00:00Z', author: 'example-owner' },
    ])
    expect(after?.issues[0]?.updatedAt).toBe('2026-10-29T12:00:00Z')
  })

  it('replaces an edited comment with the same id and keeps the others', () => {
    const after = applyCommentEvent([held(1, { comments: [{ id: 1, body: 'old' }, { id: 2, body: 'keep' }] })], comment('edited', 1, { id: 1, body: 'new comment' }))

    expect(after?.issues[0]?.comments).toEqual([
      { id: 1, body: 'new comment', createdAt: '2026-10-29T12:00:00Z', author: 'example-owner' },
      { id: 2, body: 'keep' },
    ])
  })

  it('removes a deleted comment by id', () => {
    const after = applyCommentEvent([held(1, { comments: [{ id: 1, body: 'keep' }, { id: 2, body: 'gone' }] })], comment('deleted', 1))

    expect(after?.issues[0]?.comments).toEqual([{ id: 1, body: 'keep' }])
  })

  it('returns null for a comment with no id', () => {
    expect(applyCommentEvent([held(1)], comment('created', 1, { id: null }))).toBeNull()
    expect(applyCommentEvent([held(1)], comment('created', 1, { id: undefined }))).toBeNull()
  })

  it('returns null for a comment on an issue the mirror does not hold', () => {
    expect(applyCommentEvent([held(1)], comment('created', 2))).toBeNull()
  })

  it('is pure: it leaves its input untouched', () => {
    const before = [held(1, { comments: [{ id: 1, body: 'keep' }, { id: 2, body: 'gone' }] })]
    const copy = structuredClone(before)
    applyCommentEvent(before, comment('deleted', 1))
    applyCommentEvent(before, comment('edited', 1))
    applyCommentEvent(before, comment('created', 1))
    expect(before).toEqual(copy)
  })
})

describe('applySubIssueEvent (#1133)', () => {
  it('adds the edge on both sides', () => {
    const before = [held(1), held(2, { title: 'Child', parent: null })]
    const after = applySubIssueEvent(
      before,
      event('sub_issues', 'sub_issue_added', { action: 'sub_issue_added', sub_issue: ref(2), parent_issue: ref(1) }),
    )

    expect(after?.changed).toEqual([1, 2])
    expect(after?.needsBackfill).toBe(false)
    expect(after?.issues.find((issue) => issue.number === 1)?.subIssues).toEqual([
      { number: 2, title: 'Child', state: 'open', stateReason: null, body: 'body', labels: ['ready'], updatedAt: '2026-10-29T11:00:00Z' },
    ])
    expect(after?.issues.find((issue) => issue.number === 2)?.parent).toEqual({ number: 1, state: 'open', labels: ['ready'] })
  })

  it('removes the edge from both sides', () => {
    const before = [
      held(1, { subIssues: [{ number: 2, title: 'Child', state: 'open', body: 'body', labels: [] }] }),
      held(2, { parent: { number: 1, state: 'open', labels: ['ready'] } }),
    ]
    const after = applySubIssueEvent(
      before,
      event('sub_issues', 'sub_issue_removed', { action: 'sub_issue_removed', sub_issue: ref(2), parent_issue: ref(1) }),
    )

    expect(after?.issues.find((issue) => issue.number === 1)?.subIssues).toEqual([])
    expect(after?.issues.find((issue) => issue.number === 2)?.parent).toBeNull()
  })

  it('returns null when either side is not held', () => {
    const payload = { action: 'sub_issue_added', sub_issue: ref(2), parent_issue: ref(1) }
    expect(applySubIssueEvent([held(1)], event('sub_issues', 'sub_issue_added', payload))).toBeNull()
    expect(applySubIssueEvent([held(2)], event('sub_issues', 'sub_issue_added', payload))).toBeNull()
  })

  it('is pure: it leaves its input untouched', () => {
    const before = [held(1), held(2)]
    const copy = structuredClone(before)
    applySubIssueEvent(before, event('sub_issues', 'sub_issue_added', { action: 'sub_issue_added', sub_issue: ref(2), parent_issue: ref(1) }))
    expect(before).toEqual(copy)
  })
})

describe('applyDependencyEvent (#1133)', () => {
  it('adds a blocked_by edge', () => {
    const before = [held(1, { blockedBy: [] }), held(4)]
    const after = applyDependencyEvent(
      before,
      event('issue_dependencies', 'blocked_by_added', {
        action: 'blocked_by_added',
        blocked_issue: ref(1, { updated_at: '2026-10-29T12:00:00Z' }),
        blocking_issue: ref(4),
      }),
    )

    expect(after?.changed).toEqual([1])
    expect(after?.issues[0]?.blockedBy).toEqual([{ number: 4, state: 'open' }])
    expect(after?.issues[0]?.updatedAt).toBe('2026-10-29T12:00:00Z')
  })

  it('removes a blocked_by edge', () => {
    const before = [held(1, { blockedBy: [{ number: 4, state: 'open' }, { number: 5, state: 'open' }] })]
    const after = applyDependencyEvent(
      before,
      event('issue_dependencies', 'blocked_by_removed', { action: 'blocked_by_removed', blocked_issue: ref(1), blocking_issue: ref(4) }),
    )

    expect(after?.issues[0]?.blockedBy).toEqual([{ number: 5, state: 'open' }])
  })

  it('applies blocking_added and blocking_removed to the blocked issue too', () => {
    const added = applyDependencyEvent(
      [held(1, { blockedBy: [] })],
      event('issue_dependencies', 'blocking_added', { action: 'blocking_added', blocked_issue: ref(1), blocking_issue: ref(4) }),
    )
    expect(added?.issues[0]?.blockedBy).toEqual([{ number: 4, state: 'open' }])

    const removed = applyDependencyEvent(
      [held(1, { blockedBy: [{ number: 4, state: 'open' }] })],
      event('issue_dependencies', 'blocking_removed', { action: 'blocking_removed', blocked_issue: ref(1), blocking_issue: ref(4) }),
    )
    expect(removed?.issues[0]?.blockedBy).toEqual([])
  })

  it('returns null when the blocked issue is not held', () => {
    expect(
      applyDependencyEvent(
        [held(4)],
        event('issue_dependencies', 'blocked_by_added', { action: 'blocked_by_added', blocked_issue: ref(1), blocking_issue: ref(4) }),
      ),
    ).toBeNull()
  })

  it('is pure: it leaves its input untouched', () => {
    const before = [held(1, { blockedBy: [] })]
    const copy = structuredClone(before)
    applyDependencyEvent(
      before,
      event('issue_dependencies', 'blocked_by_added', { action: 'blocked_by_added', blocked_issue: ref(1), blocking_issue: ref(4) }),
    )
    expect(before).toEqual(copy)
  })
})
// docketship#5065: GitHub's issue objects name their repo in `repository_url`. A number from another repo is not the held issue with that number.
describe('an edge whose other end is in another repo (#5065)', () => {
  const OTHER = 'acme/other'
  const real = (number: number, repo = REPO, over: Record<string, unknown> = {}) => ({ number, repository_url: `https://api.github.com/repos/${repo}`, ...over })
  const link = (action: string, parent: Record<string, unknown>, child: Record<string, unknown>) => event('sub_issues', action, { action, sub_issue: child, parent_issue: parent })
  const find = (reduced: { issues: MirrorIssue[] } | null, number: number) => reduced?.issues.find((issue) => issue.number === number)

  it('parent_issue_added from another repo leaves the same-numbered local issue alone and clears the child\'s local parent', () => {
    const before = [held(1), held(2, { parent: { number: 9, state: 'open', labels: [] } })]
    const after = applySubIssueEvent(before, link('parent_issue_added', real(1, OTHER), real(2, REPO, { updated_at: '2026-10-29T12:00:00Z' })))

    expect(after?.changed).toEqual([2])
    expect(find(after, 1)?.subIssues).toBeUndefined()
    expect(find(after, 2)?.parent).toBeNull()
    expect(find(after, 2)?.updatedAt).toBe('2026-10-29T12:00:00Z')
  })

  it('parent_issue_removed from another repo keeps the child\'s local parent', () => {
    const before = [held(1, { subIssues: [{ number: 2, title: 'Child', state: 'open', body: '', labels: [] }] }), held(2, { parent: { number: 1, state: 'open', labels: [] } })]
    const after = applySubIssueEvent(before, link('parent_issue_removed', real(1, OTHER), real(2)))

    expect(after).toMatchObject({ changed: [], needsBackfill: false })
  })

  it('needs a read when the child of a parent in another repo is not held', () => {
    expect(applySubIssueEvent([held(1)], link('parent_issue_added', real(1, OTHER), real(2)))).toBeNull()
  })

  it('sub_issue_added of a child in another repo lists it under the epic from the payload and leaves the same-numbered local issue alone', () => {
    const child = real(2, OTHER, { title: 'Far child', state: 'closed', state_reason: 'completed', body: '## Done when', labels: [{ name: 'story' }], updated_at: '2026-10-29T12:00:00Z' })
    const before = [held(1, { subIssues: [{ number: 2, title: 'Near child', state: 'open', body: 'body', labels: [] }] }), held(2)]
    const after = applySubIssueEvent(before, link('sub_issue_added', real(1), child))

    expect(after?.changed).toEqual([1])
    expect(find(after, 2)?.parent).toBeUndefined()
    expect(find(after, 1)?.subIssues).toEqual([
      { number: 2, title: 'Near child', state: 'open', body: 'body', labels: [] },
      { number: 2, title: 'Far child', state: 'closed', stateReason: 'completed', body: '## Done when', labels: ['story'], repo: OTHER, updatedAt: '2026-10-29T12:00:00Z' },
    ])

    const removed = applySubIssueEvent(after!.issues, link('sub_issue_removed', real(1), child))

    expect(find(removed, 1)?.subIssues).toEqual([{ number: 2, title: 'Near child', state: 'open', body: 'body', labels: [] }])
  })

  it('linking a local child keeps the epic\'s same-numbered child from another repo', () => {
    const far = { number: 2, title: 'Far child', state: 'open' as const, body: '', labels: [], repo: OTHER }
    const after = applySubIssueEvent([held(1, { subIssues: [far] }), held(2)], link('sub_issue_added', real(1), real(2)))

    expect(find(after, 1)?.subIssues?.map((sub) => sub.repo)).toEqual([OTHER, undefined])
  })

  it('needs a read when the payload of a child in another repo carries no title or state', () => {
    expect(applySubIssueEvent([held(1)], link('sub_issue_added', real(1), real(2, OTHER)))).toBeNull()
  })

  const dependency = (blocked: Record<string, unknown>, blocking: Record<string, unknown>, action = 'blocked_by_added') =>
    event('issue_dependencies', action, { action, blocked_issue: blocked, blocking_issue: blocking })

  it('a blocker in another repo keeps its repo and takes its state from the payload, not from the same-numbered local issue', () => {
    const after = applyDependencyEvent([held(1, { blockedBy: [{ number: 4, state: 'closed' }] }), held(4, { state: 'closed' })], dependency(real(1), real(4, OTHER, { state: 'open' })))

    expect(find(after, 1)?.blockedBy).toEqual([{ number: 4, state: 'closed' }, { number: 4, state: 'open', repo: OTHER }])
  })

  it('a blocked issue in another repo changes no held issue', () => {
    const after = applyDependencyEvent([held(1), held(4)], dependency(real(1, OTHER), real(4), 'blocking_added'))

    expect(after).toMatchObject({ changed: [], needsBackfill: false })
  })
})
