// reqts/approvals-reviewer-reply.md (docketship#306): a reply from a reviewer named in an `approvals:` gate removes that reviewer's waiting label,
// adds `needs-review`, and wakes the story's thread. The tests drive the webhook delivery into `createHubGithub` and the hook behind it.
import { describe, expect, it } from 'vitest'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { createReviewerReplyHook, issueCommentsReader, reviewerLabelWriter, type HeldStory, type ReviewerReply, type ReviewerReplyHookOptions } from '../../../packages/hub/src/reviewer-reply.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import type { ApprovalGate } from '../../../src/core/approvals.ts'
import type { ThreadFacts } from '../../../src/core/model.ts'

const REPO = 'acme/app'
const STORY = `story:${REPO}#7`
const NOW = Date.parse('2026-12-18T12:00:00Z')
const AT = '2026-12-18T11:59:00Z'
const user = (login: string, type = 'User') => ({ login, type })

const reviewFrame = (over: { login?: string; type?: string; state?: string; action?: string; prState?: string } = {}): unknown => ({
  type: 'delivery', id: `d-review-${over.login ?? 'reviewer-a'}`, repo: REPO, event: 'pull_request_review', updatedAt: AT,
  state: {
    action: over.action ?? 'submitted',
    review: { id: 5001, state: over.state ?? 'commented', body: 'Looks wrong.', submitted_at: AT, html_url: `https://github.com/${REPO}/pull/14#pullrequestreview-5001`, user: user(over.login ?? 'reviewer-a', over.type) },
    pull_request: { number: 14, state: over.prState ?? 'open', updated_at: AT },
  },
})

const commentFrame = (over: { on: 'pr' | 'issue'; login?: string; type?: string; body?: string }): unknown => ({
  type: 'delivery', id: `d-comment-${over.on}`, repo: REPO, event: 'issue_comment', updatedAt: AT,
  state: {
    action: 'created',
    issue: { number: over.on === 'pr' ? 14 : 7, state: 'open', updated_at: AT, ...(over.on === 'pr' ? { pull_request: { url: `https://api.github.com/repos/${REPO}/pulls/14` } } : {}) },
    comment: { id: 6001, body: over.body ?? 'Reply.', created_at: AT, html_url: `https://github.com/${REPO}/${over.on === 'pr' ? 'pull/14' : 'issues/7'}#issuecomment-6001`, user: user(over.login ?? 'reviewer-a', over.type) },
  },
})

describe('the hub github webhook reports a reviewer reply', () => {
  const build = (seen: unknown[]) => createHubGithub({ store: createMemoryStateStore(), repos: [REPO], onReviewerReply: (r) => void seen.push(r) })

  it('reports a COMMENTED pull request review', async () => {
    const seen: unknown[] = []
    await build(seen).applyDelivery(reviewFrame())
    expect(seen).toEqual([{ repo: REPO, kind: 'pr-review', number: 14, replyId: 'review:5001', login: 'reviewer-a', createdAt: AT, url: `https://github.com/${REPO}/pull/14#pullrequestreview-5001` }])
  })

  it('reports a comment on a PR and a comment on an issue', async () => {
    const seen: unknown[] = []
    const github = build(seen)
    await github.applyDelivery(commentFrame({ on: 'pr' }))
    await github.applyDelivery(commentFrame({ on: 'issue' }))
    expect(seen).toEqual([
      { repo: REPO, kind: 'pr-comment', number: 14, replyId: 'comment:6001', login: 'reviewer-a', createdAt: AT, url: `https://github.com/${REPO}/pull/14#issuecomment-6001` },
      { repo: REPO, kind: 'issue-comment', number: 7, replyId: 'comment:6001', login: 'reviewer-a', createdAt: AT, url: `https://github.com/${REPO}/issues/7#issuecomment-6001` },
    ])
  })

  it.each([
    ['a bot review', reviewFrame({ login: 'ci[bot]', type: 'Bot' })],
    ['an approving review', reviewFrame({ state: 'approved' })],
    ['a changes-requested review', reviewFrame({ state: 'changes_requested' })],
    ['an edited review', reviewFrame({ action: 'edited' })],
    ['a review on a closed PR', reviewFrame({ prState: 'closed' })],
    ['a bot comment', commentFrame({ on: 'pr', login: 'ci[bot]', type: 'Bot' })],
    ['a docketship marker comment', commentFrame({ on: 'issue', body: '<!-- docketship:brief -->\nbrief' })],
  ])('reports nothing for %s', async (_name, delivery) => {
    const seen: unknown[] = []
    await build(seen).applyDelivery(delivery)
    expect(seen).toEqual([])
  })
})

describe('the reviewer reply hook', () => {
  const gate = (): ApprovalGate => ({
    id: 'domain', stage: 'pr', paths: [], labels: ['needs-a', 'needs-b'], reviewers: ['reviewer-a', 'Reviewer-B'],
    reviewerLabels: [{ login: 'reviewer-a', label: 'needs-a' }, { login: 'Reviewer-B', label: 'needs-b' }],
    clearedBy: 'label:release-ok', nudgeAfterMs: null, blocksStart: false, blocksMerge: true,
  })
  const reply = (over: Partial<ReviewerReply> = {}): ReviewerReply => ({ repo: REPO, kind: 'pr-review', number: 14, replyId: 'review:5001', login: 'reviewer-a', createdAt: AT, url: `https://github.com/${REPO}/pull/14#pullrequestreview-5001`, ...over })
  const thread = (over: { updatedAt?: string; live?: boolean } = {}): ThreadFacts =>
    ({ threadId: 'thr-1', updatedAt: over.updatedAt ?? '2026-12-18T11:00:00Z', settledAt: null, archivedAt: null, deletedAt: null, runs: [{ status: over.live === true ? 'running' : 'completed' }] }) as unknown as ThreadFacts

  function rig(opts: { threads?: ThreadFacts[]; labels?: string[]; closes?: number[]; holds?: boolean; gates?: ApprovalGate[]; noPr?: boolean; held?: HeldStory | null; comments?: ReviewerReply[] } = {}) {
    const writes: Array<{ repo: string; number: number; add: string[]; remove: string[] }> = []
    const replies: Array<[string, string]> = []
    const launches: Array<[string, string]> = []
    const logs: string[] = []
    const options: ReviewerReplyHookOptions = {
      holds: async () => opts.holds ?? true,
      gatesOf: () => opts.gates ?? [gate()],
      prsFor: async (r) => opts.noPr === true ? [] : (r.kind === 'issue-comment' ? [{ number: 14, labels: opts.labels ?? ['needs-a', 'needs-b'], closes: [r.number] }] : [{ number: r.number, labels: opts.labels ?? ['needs-a', 'needs-b'], closes: opts.closes ?? [7] }]),
      writeLabels: async (repo, number, plan) => void writes.push({ repo, number, add: [...plan.add], remove: [...plan.remove] }),
      threadsOf: async (key) => (key === STORY ? (opts.threads ?? [thread()]) : []),
      reply: async (key, text) => void replies.push([key, text]),
      launch: async (key, text) => void launches.push([key, text]),
      heldStoryOf: async (repo, number) => (opts.held !== undefined && opts.held !== null && opts.held.repo === repo && opts.held.number === number ? opts.held : null),
      heldStories: async () => (opts.held === undefined || opts.held === null ? [] : [opts.held]),
      commentsOf: async () => opts.comments ?? [],
      now: () => NOW,
      log: (line) => void logs.push(line),
    }
    return { hook: createReviewerReplyHook(options), writes, replies, launches, logs }
  }

  it('adds needs-review, removes the replier\'s label, and leaves the other reviewer\'s label', async () => {
    const r = rig()
    await r.hook.onReply(reply())
    expect(r.writes).toEqual([{ repo: REPO, number: 14, add: ['needs-review'], remove: ['needs-a'] }])
  })

  it('writes the same labels on the PR for a comment on the PR and for a comment on the issue it closes', async () => {
    const onPr = rig()
    await onPr.hook.onReply(reply({ kind: 'pr-comment', replyId: 'comment:6001' }))
    const onIssue = rig()
    await onIssue.hook.onReply(reply({ kind: 'issue-comment', number: 7, replyId: 'comment:6001' }))
    expect(onPr.writes).toEqual([{ repo: REPO, number: 14, add: ['needs-review'], remove: ['needs-a'] }])
    expect(onIssue.writes).toEqual(onPr.writes)
  })

  it('matches the login case-insensitively', async () => {
    const r = rig()
    await r.hook.onReply(reply({ login: 'reviewer-b' }))
    expect(r.writes).toEqual([{ repo: REPO, number: 14, add: ['needs-review'], remove: ['needs-b'] }])
  })

  it.each([
    ['a login in no gate', reply({ login: 'someone-else' })],
    ['a reply with no waiting label on the PR', reply({ login: 'reviewer-b' })],
  ])('writes no label and wakes no thread for %s', async (_name, r1) => {
    const r = rig({ labels: ['needs-a'] })
    await r.hook.onReply(r1)
    expect(r.writes).toEqual([])
    expect(r.replies).toEqual([])
    expect(r.launches).toEqual([])
  })

  it('wakes the story\'s ended thread once, with the reply\'s URL', async () => {
    const r = rig()
    await r.hook.onReply(reply())
    expect(r.launches).toEqual([])
    expect(r.replies).toHaveLength(1)
    expect(r.replies[0]?.[0]).toBe(STORY)
    expect(r.replies[0]?.[1]).toContain('@reviewer-a')
    expect(r.replies[0]?.[1]).toContain(`https://github.com/${REPO}/pull/14#pullrequestreview-5001`)
  })

  it('starts one Answer launch carrying the URL when the story has no thread', async () => {
    const r = rig({ threads: [] })
    await r.hook.onReply(reply())
    expect(r.replies).toEqual([])
    expect(r.launches).toHaveLength(1)
    expect(r.launches[0]?.[0]).toBe(STORY)
    expect(r.launches[0]?.[1]).toContain(`https://github.com/${REPO}/pull/14#pullrequestreview-5001`)
  })

  it('sends nothing on a second delivery of the same reply', async () => {
    const r = rig()
    await r.hook.onReply(reply())
    await r.hook.onReply(reply())
    expect(r.writes).toHaveLength(1)
    expect(r.replies).toHaveLength(1)
  })

  it('sends nothing on a redelivery after the label is gone (a restarted hub)', async () => {
    const r = rig({ labels: ['needs-b', 'needs-review'] })
    await r.hook.onReply(reply())
    expect(r.writes).toEqual([])
    expect(r.replies).toEqual([])
  })

  it.each([
    ['a run is live', { threads: [thread({ live: true })] }, reply()],
    ['the thread was active after the reply', { threads: [thread({ updatedAt: '2026-12-18T11:59:30Z' })] }, reply()],
  ])('writes the label and wakes nothing when %s', async (_name, opts, r1) => {
    const r = rig(opts)
    await r.hook.onReply(r1)
    expect(r.writes).toHaveLength(1)
    expect(r.replies).toEqual([])
  })

  it('writes the label and wakes no story for a PR that closes no single story', async () => {
    const r = rig({ closes: [] })
    await r.hook.onReply(reply())
    expect(r.writes).toHaveLength(1)
    expect(r.replies).toEqual([])
    expect(r.launches).toEqual([])
  })

  it('acts on nothing for a reply older than 15 minutes (a replayed delivery)', async () => {
    const r = rig()
    await r.hook.onReply(reply({ createdAt: '2026-12-18T11:40:00Z' }))
    expect(r.writes).toEqual([])
    expect(r.replies).toEqual([])
  })

  it('acts on nothing while another hub holds the launch class', async () => {
    const r = rig({ holds: false })
    await r.hook.onReply(reply())
    expect(r.writes).toEqual([])
    expect(r.replies).toEqual([])
  })
})

// docketship#424: a story held by a status marker that no PR closes has no label to move, so the reply wakes the story alone.
describe('the reviewer reply hook on a held story with no PR', () => {
  const gate = (): ApprovalGate => ({
    id: 'domain', stage: 'story', paths: [], labels: [], reviewers: ['reviewer-a', 'Reviewer-B'],
    clearedBy: 'label:release-ok', nudgeAfterMs: null, blocksStart: false, blocksMerge: false,
  })
  const HELD: HeldStory = { repo: REPO, number: 7, since: '2026-10-27T10:00:00Z', labels: [] }
  const COMMENT_URL = `https://github.com/${REPO}/issues/7#issuecomment-6001`
  const comment = (over: Partial<ReviewerReply> = {}): ReviewerReply => ({ repo: REPO, kind: 'issue-comment', number: 7, replyId: 'comment:6001', login: 'reviewer-a', createdAt: AT, url: COMMENT_URL, ...over })
  const thread = (over: { updatedAt?: string } = {}): ThreadFacts =>
    ({ threadId: 'thr-1', updatedAt: over.updatedAt ?? '2026-12-18T11:00:00Z', settledAt: null, archivedAt: null, deletedAt: null, runs: [{ status: 'completed' }] }) as unknown as ThreadFacts

  function rig(opts: { threads?: ThreadFacts[]; held?: HeldStory | null; comments?: ReviewerReply[]; holds?: boolean } = {}) {
    const writes: unknown[] = []
    const replies: Array<[string, string]> = []
    const launches: Array<[string, string]> = []
    const options: ReviewerReplyHookOptions = {
      holds: async () => opts.holds ?? true,
      gatesOf: () => [gate()],
      prsFor: async () => [],
      writeLabels: async (...args) => void writes.push(args),
      threadsOf: async (key) => (key === STORY ? (opts.threads ?? []) : []),
      reply: async (key, text) => void replies.push([key, text]),
      launch: async (key, text) => void launches.push([key, text]),
      heldStoryOf: async (repo, number) => (opts.held === null ? null : repo === REPO && number === 7 ? (opts.held ?? HELD) : null),
      heldStories: async () => (opts.held === null ? [] : [opts.held ?? HELD]),
      commentsOf: async () => opts.comments ?? [],
      now: () => NOW,
    }
    return { hook: createReviewerReplyHook(options), writes, replies, launches }
  }

  it('starts one Answer launch carrying the comment URL when the story has no thread', async () => {
    const r = rig()
    await r.hook.onReply(comment())
    expect(r.writes).toEqual([])
    expect(r.replies).toEqual([])
    expect(r.launches).toHaveLength(1)
    expect(r.launches[0]?.[0]).toBe(STORY)
    expect(r.launches[0]?.[1]).toContain(COMMENT_URL)
    expect(r.launches[0]?.[1]).toContain('@reviewer-a')
  })

  it('sends one reply to the story\'s newest thread carrying the comment URL', async () => {
    const r = rig({ threads: [thread()] })
    await r.hook.onReply(comment())
    expect(r.launches).toEqual([])
    expect(r.replies).toHaveLength(1)
    expect(r.replies[0]?.[0]).toBe(STORY)
    expect(r.replies[0]?.[1]).toContain(COMMENT_URL)
  })

  it('sends nothing on a second delivery of the same comment', async () => {
    const r = rig()
    await r.hook.onReply(comment())
    await r.hook.onReply(comment())
    expect(r.launches).toHaveLength(1)
  })

  it.each([
    ['a login in no gate', { held: undefined, over: { login: 'someone-else' } }],
    ['a story no marker holds', { held: null, over: {} }],
    ['a comment written before the hold', { held: undefined, over: { createdAt: '2026-10-01T00:00:00Z' } }],
  ])('wakes nothing for %s', async (_name, { held, over }) => {
    const r = rig(held === null ? { held: null } : {})
    await r.hook.onReply(comment(over))
    expect(r.launches).toEqual([])
    expect(r.replies).toEqual([])
  })

  it('wakes nothing while another hub holds the launch class', async () => {
    const r = rig({ holds: false })
    await r.hook.onReply(comment())
    expect(r.launches).toEqual([])
  })

  describe('the backfill pass', () => {
    const OLD = comment({ createdAt: '2026-12-01T09:00:00Z' })

    it('wakes the story once for a gate reviewer\'s comment older than 15 minutes, and sends nothing on a second pass', async () => {
      const r = rig({ comments: [OLD] })
      await r.hook.backfill()
      expect(r.launches).toHaveLength(1)
      expect(r.launches[0]?.[0]).toBe(STORY)
      expect(r.launches[0]?.[1]).toContain(COMMENT_URL)
      await r.hook.backfill()
      expect(r.launches).toHaveLength(1)
      expect(r.replies).toEqual([])
    })

    it('reads a comment the live hook dropped as a replay', async () => {
      const r = rig({ comments: [OLD] })
      await r.hook.onReply(OLD)
      expect(r.launches).toEqual([])
      await r.hook.backfill()
      expect(r.launches).toHaveLength(1)
    })

    it('sends nothing for a comment written before the hold, a login in no gate, or a story the thread touched after the comment', async () => {
      const r = rig({ comments: [comment({ replyId: 'comment:1', createdAt: '2026-10-01T00:00:00Z' }), comment({ replyId: 'comment:2', login: 'someone-else', createdAt: '2026-12-01T09:00:00Z' })] })
      await r.hook.backfill()
      expect(r.launches).toEqual([])
      const touched = rig({ threads: [thread({ updatedAt: '2026-12-05T00:00:00Z' })], comments: [OLD] })
      await touched.hook.backfill()
      expect(touched.replies).toEqual([])
      expect(touched.launches).toEqual([])
    })

    it('acts on nothing while another hub holds the launch class', async () => {
      const r = rig({ holds: false, comments: [OLD] })
      await r.hook.backfill()
      expect(r.launches).toEqual([])
    })
  })
})

describe('the reviewer label writer', () => {
  it('adds the labels, then removes each one, on the PR\'s repo', async () => {
    const calls: Array<{ args: string[]; repo: string | undefined }> = []
    const write = reviewerLabelWriter({ run: async (args, opts) => void calls.push({ args, repo: opts?.repo }) })
    await write(REPO, 14, { add: ['needs-review'], remove: ['needs-a'] })
    expect(calls).toEqual([
      { args: ['api', `repos/${REPO}/issues/14/labels`, '-X', 'POST', '-f', 'labels[]=needs-review'], repo: REPO },
      { args: ['api', `repos/${REPO}/issues/14/labels/needs-a`, '-X', 'DELETE'], repo: REPO },
    ])
  })

  it('treats a removal of a label already gone as done, and throws any other failure', async () => {
    const gone = reviewerLabelWriter({ run: async (args) => { if (args.includes('DELETE')) throw new Error('gh: Label does not exist (HTTP 404)') } })
    await expect(gone(REPO, 14, { add: ['needs-review'], remove: ['needs-a'] })).resolves.toBeUndefined()
    const down = reviewerLabelWriter({ run: async () => { throw new Error('gh: HTTP 502') } })
    await expect(down(REPO, 14, { add: ['needs-review'], remove: ['needs-a'] })).rejects.toThrow('502')
  })
})

describe('the issue comments reader', () => {
  it('reads one paginated call on the repo\'s App token and returns each comment as a reply record', async () => {
    const calls: Array<{ args: string[]; repo: string | undefined }> = []
    const read = issueCommentsReader({
      run: async (args, opts) => {
        calls.push({ args, repo: opts?.repo })
        return { stdout: `${JSON.stringify({ id: 6001, login: 'reviewer-a', createdAt: AT, url: `https://github.com/${REPO}/issues/7#issuecomment-6001` })}\n\n${JSON.stringify({ id: 6002, login: 'reviewer-b', createdAt: AT })}\n` }
      },
    })
    const replies = await read(REPO, 7)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.repo).toBe(REPO)
    expect(calls[0]?.args.slice(0, 3)).toEqual(['api', '--paginate', `repos/${REPO}/issues/7/comments?per_page=100`])
    expect(replies).toEqual([
      { repo: REPO, kind: 'issue-comment', number: 7, replyId: 'comment:6001', login: 'reviewer-a', createdAt: AT, url: `https://github.com/${REPO}/issues/7#issuecomment-6001` },
      { repo: REPO, kind: 'issue-comment', number: 7, replyId: 'comment:6002', login: 'reviewer-b', createdAt: AT, url: `https://github.com/${REPO}/issues/7#issuecomment-6002` },
    ])
  })
})
