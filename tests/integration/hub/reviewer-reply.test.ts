// reqts/approvals-reviewer-reply.md (docketship#306): a reply from a reviewer named in an `approvals:` gate removes that reviewer's waiting label,
// adds `needs-review`, and wakes the story's thread. The tests drive the webhook delivery into `createHubGithub` and the hook behind it.
import { describe, expect, it } from 'vitest'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { createReviewerReplyHook, reviewerLabelWriter, type ReviewerReply, type ReviewerReplyHookOptions } from '../../../packages/hub/src/reviewer-reply.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import type { ApprovalGate } from '../../../src/core/approvals.ts'
import type { ThreadFacts } from '../../../src/core/model.ts'
import { personWaitLogin } from '../../../src/core/reviewer-reply.ts'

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
  const thread = (over: { updatedAt?: string; live?: boolean; says?: string } = {}): ThreadFacts =>
    ({
      threadId: 'thr-1', updatedAt: over.updatedAt ?? '2026-12-18T11:00:00Z', settledAt: null, archivedAt: null, deletedAt: null, openUserInput: null,
      runs: [{ status: over.live === true ? 'running' : 'completed', ordinal: 1 }],
      messages: [{ id: 'm-1', role: 'assistant', text: over.says ?? 'Pushed the fix.', streaming: false, createdAt: over.updatedAt ?? '2026-12-18T11:00:00Z' }],
    }) as unknown as ThreadFacts

  function rig(opts: { threads?: ThreadFacts[]; labels?: string[]; closes?: number[]; holds?: boolean; gates?: ApprovalGate[] } = {}) {
    const writes: Array<{ repo: string; number: number; add: string[]; remove: string[] }> = []
    const replies: Array<[string, string]> = []
    const launches: Array<[string, string]> = []
    const logs: string[] = []
    const options: ReviewerReplyHookOptions = {
      holds: async () => opts.holds ?? true,
      gatesOf: () => opts.gates ?? [gate()],
      prsFor: async (r) => (r.kind === 'issue-comment' ? [{ number: 14, labels: opts.labels ?? ['needs-a', 'needs-b'], closes: [r.number] }] : [{ number: r.number, labels: opts.labels ?? ['needs-a', 'needs-b'], closes: opts.closes ?? [7] }]),
      writeLabels: async (repo, number, plan) => void writes.push({ repo, number, add: [...plan.add], remove: [...plan.remove] }),
      threadsOf: async (key) => (key === STORY ? (opts.threads ?? [thread()]) : []),
      personWaitOf: async (repo, _story, t) => personWaitLogin(t, null, repo),
      reply: async (key, text) => void replies.push([key, text]),
      launch: async (key, text) => void launches.push([key, text]),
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
  describe('a reply from the login the story\'s ended thread waits on (WAITING ON PERSON)', () => {
    const waiting = () => [thread({ says: 'Drafted the copy.\n\nWAITING ON PERSON @Alice: confirm the launch copy on issue #7.' })]
    const fromAlice = (over: Partial<ReviewerReply> = {}) => reply({ kind: 'issue-comment', number: 7, replyId: 'comment:7001', login: 'alice', url: `https://github.com/${REPO}/issues/7#issuecomment-7001`, ...over })

    it('wakes the ended thread once with the reply\'s URL, and writes no label', async () => {
      const r = rig({ threads: waiting() })
      await r.hook.onReply(fromAlice())
      expect(r.writes).toEqual([])
      expect(r.launches).toEqual([])
      expect(r.replies).toHaveLength(1)
      expect(r.replies[0]?.[0]).toBe(STORY)
      expect(r.replies[0]?.[1]).toContain('@alice')
      expect(r.replies[0]?.[1]).toContain(`https://github.com/${REPO}/issues/7#issuecomment-7001`)
    })

    it('wakes the thread for a comment on the PR that closes the story', async () => {
      const r = rig({ threads: waiting() })
      await r.hook.onReply(fromAlice({ kind: 'pr-comment', number: 14, url: `https://github.com/${REPO}/pull/14#issuecomment-7001` }))
      expect(r.writes).toEqual([])
      expect(r.replies).toHaveLength(1)
      expect(r.replies[0]?.[1]).toContain(`https://github.com/${REPO}/pull/14#issuecomment-7001`)
    })

    it('does not wake the thread for a comment from a different human login', async () => {
      const r = rig({ threads: waiting() })
      await r.hook.onReply(fromAlice({ login: 'bob' }))
      expect(r.writes).toEqual([])
      expect(r.replies).toEqual([])
      expect(r.launches).toEqual([])
    })

    it('sends nothing on a second delivery of the same comment', async () => {
      const r = rig({ threads: waiting() })
      await r.hook.onReply(fromAlice())
      await r.hook.onReply(fromAlice())
      expect(r.replies).toHaveLength(1)
    })

    it('starts no launch when the story has no thread', async () => {
      const r = rig({ threads: [] })
      await r.hook.onReply(fromAlice())
      expect(r.replies).toEqual([])
      expect(r.launches).toEqual([])
    })

    it('sends one message when the waited-on login is also a gate reviewer with a waiting label', async () => {
      const r = rig({ threads: [thread({ says: 'WAITING ON PERSON @reviewer-a: check the schema.' })] })
      await r.hook.onReply(reply())
      expect(r.writes).toEqual([{ repo: REPO, number: 14, add: ['needs-review'], remove: ['needs-a'] }])
      expect(r.replies).toHaveLength(1)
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
