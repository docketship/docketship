// A new comment on an open PR reaches the PR's thread, or starts a Thread on this when the PR has none. Before this, the hub dropped every
// `issue_comment` on a PR (`deliveredIssueOf` in github.ts), so a comment the owner left after the thread ended moved nothing.
import { describe, expect, it } from 'vitest'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { createPrCommentHook, type PrComment } from '../../../packages/hub/src/pr-comment.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import type { ThreadFacts } from '../../../src/core/model.ts'

const REPO = 'acme/app'
const KEY = `pr:${REPO}#14`
const NOW = Date.parse('2026-11-15T12:00:00Z')

const frame = (over: { user?: Record<string, unknown>; body?: string; action?: string; issue?: Record<string, unknown> } = {}): unknown => ({
  type: 'delivery', id: `d-${over.body ?? 'c'}`, repo: REPO, event: 'issue_comment', updatedAt: '2026-11-15T11:59:00Z',
  state: {
    action: over.action ?? 'created',
    issue: { number: 14, state: 'open', updated_at: '2026-11-15T11:59:00Z', pull_request: { url: `https://api.github.com/repos/${REPO}/pulls/14` }, ...over.issue },
    comment: { id: 901, body: over.body ?? 'Please rename the flag.', created_at: '2026-11-15T11:59:00Z', html_url: `https://github.com/${REPO}/pull/14#issuecomment-901`, user: { login: 'owner', type: 'User', ...over.user } },
  },
})

describe('the hub github webhook reports a comment on a PR', () => {
  const build = (seen: unknown[]) => createHubGithub({ store: createMemoryStateStore(), repos: [REPO], onPrComment: (c) => void seen.push(c) })

  it('calls onPrComment with the PR, the author and the body', async () => {
    const seen: unknown[] = []
    await build(seen).applyDelivery(frame())
    expect(seen).toEqual([{ repo: REPO, number: 14, commentId: 901, login: 'owner', body: 'Please rename the flag.', createdAt: '2026-11-15T11:59:00Z', url: `https://github.com/${REPO}/pull/14#issuecomment-901` }])
  })

  it.each([
    ['a bot', frame({ user: { login: 'blacksmith-sh[bot]', type: 'Bot' } })],
    ['a docketship marker', frame({ body: '<!-- docketship:brief -->\n## For the owner' })],
    ['a Mark reviewed note', frame({ body: 'Marked reviewed by the owner in docketship at abc1234.' })],
    ['an edit', frame({ action: 'edited' })],
    ['an issue, not a PR', frame({ issue: { pull_request: undefined } })],
    ['a closed PR', frame({ issue: { state: 'closed' } })],
  ])('does not call it for %s', async (_name, delivery) => {
    const seen: unknown[] = []
    await build(seen).applyDelivery(delivery)
    expect(seen).toEqual([])
  })
})

describe('the PR comment hook', () => {
  const comment = (over: Partial<PrComment> = {}): PrComment => ({ repo: REPO, number: 14, commentId: 901, login: 'owner', body: 'Please rename the flag.', createdAt: '2026-11-15T11:59:00Z', url: 'https://github.com/acme/app/pull/14#issuecomment-901', ...over })
  const thread = (over: { updatedAt?: string; live?: boolean } = {}): ThreadFacts =>
    ({ threadId: 'thr-1', updatedAt: over.updatedAt ?? '2026-11-15T11:00:00Z', settledAt: null, archivedAt: null, deletedAt: null, runs: [{ status: over.live === true ? 'running' : 'completed' }] }) as unknown as ThreadFacts

  function rig(threads: ThreadFacts[], holds = true) {
    const replies: Array<[string, string]> = []
    const launches: Array<[string, string]> = []
    const logs: string[] = []
    const hook = createPrCommentHook({
      holds: async () => holds,
      threadsOf: async (key) => (key === KEY ? threads : []),
      reply: async (_key, threadId, text) => void replies.push([threadId, text]),
      launch: async (key, text) => void launches.push([key, text]),
      now: () => NOW,
      log: (line) => void logs.push(line),
    })
    return { hook, replies, launches, logs }
  }

  it('sends the comment to the thread that ended before it was posted', async () => {
    const r = rig([thread()])
    await r.hook.onComment(comment())
    expect(r.launches).toEqual([])
    expect(r.replies).toHaveLength(1)
    expect(r.replies[0]?.[0]).toBe('thr-1')
    expect(r.replies[0]?.[1]).toContain('@owner')
    expect(r.replies[0]?.[1]).toContain('Please rename the flag.')
    expect(r.replies[0]?.[1]).toContain('https://github.com/acme/app/pull/14#issuecomment-901')
  })

  it('sends nothing for the hub\'s own done-check comment on a PR with no thread', async () => {
    const r = rig([])
    await r.hook.onComment(comment({ body: 'docketship done-check at `abc1234`\n\n- [x] **met**: ok' }))
    expect(r.launches).toEqual([])
    expect(r.replies).toEqual([])
    expect(r.logs.join('\n')).toContain('done-check')
  })

  it('sends nothing for the hub\'s own done-check comment on a PR with an idle thread', async () => {
    const r = rig([thread()])
    await r.hook.onComment(comment({ body: 'docketship done-check at `abc1234`\n\n- [ ] **unmet**: no' }))
    expect(r.launches).toEqual([])
    expect(r.replies).toEqual([])
  })

  it('starts a Thread on this carrying the comment when the PR has no thread', async () => {
    const r = rig([])
    await r.hook.onComment(comment())
    expect(r.replies).toEqual([])
    expect(r.launches.map(([key]) => key)).toEqual([KEY])
    expect(r.launches[0]?.[1]).toContain('Please rename the flag.')
  })

  it('sends one message for a repeated delivery of the same comment', async () => {
    const r = rig([thread()])
    await r.hook.onComment(comment())
    await r.hook.onComment(comment())
    expect(r.replies).toHaveLength(1)
  })

  it.each([
    ['a run is live (the thread may have posted it)', [thread({ live: true })], comment()],
    ['the thread was active after the comment was posted (its own comment)', [thread({ updatedAt: '2026-11-15T11:59:30Z' })], comment()],
    ['the comment is older than 15 minutes (a replayed delivery)', [thread()], comment({ createdAt: '2026-11-15T11:40:00Z' })],
  ])('sends nothing when %s', async (_name, threads, c) => {
    const r = rig(threads)
    await r.hook.onComment(c)
    expect(r.replies).toEqual([])
    expect(r.launches).toEqual([])
  })

  it('does nothing while another hub holds the launch class', async () => {
    const r = rig([thread()], false)
    await r.hook.onComment(comment())
    expect(r.replies).toEqual([])
    expect(r.launches).toEqual([])
  })
})
