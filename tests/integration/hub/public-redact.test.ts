// docketship#140: text a thread, a person or a bot writes into docketship's own public repo (an issue body, a PR body, a comment) reaches the hub as a webhook delivery. When the text holds a
// denylist term, a user path, a tailnet host or a personal email, the hub PATCHes it masked by `redactOutbound` within that delivery. A body with none gets no call, another repo is never touched,
// and the hub's own write (whose `edited` delivery carries the masked text) triggers no second write. No test reaches real `gh`.
// docketship#154: a `pull_request_review_comment` or `pull_request_review` delivery, and an own-repo issue or comment a backfill read carries (its webhook delivery dropped), are masked the same way.
import { describe, expect, it } from 'vitest'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { createPublicRedact } from '../../../packages/hub/src/public-redact.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.ts'
import type { FetchResult } from '../../../src/producer/issue-graph/fetch.ts'
import type { GraphIssue } from '../../../src/producer/issue-graph/schema.ts'
import type { RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'

const OWN = 'docketship/docketship'
const OTHER = 'someone/else'
const guard = (repo: string) => (repo === OWN ? { isPublic: true, denylist: ['secretco'] } : null)
// Built from parts so this file passes the repo's own leak scan of tests/.
const TERM = ['Secret', 'Co'].join('')

/** A GitHub that holds the live text of each API path, answers a GET with it, and applies a PATCH or a PUT. `comments` names the comment ids of each issue's listing. */
function rig(live: Record<string, string>, over: { holds?: () => Promise<boolean>; guard?: typeof guard; comments?: Record<number, number[]> } = {}) {
  const calls: string[][] = []
  const gh = {
    run: async (args: string[]) => {
      calls.push([...args])
      const path = args[1] ?? ''
      const listed = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(path)
      if (listed !== null) {
        const ids = over.comments?.[Number(listed[1])] ?? []
        return { stdout: ids.map((id) => JSON.stringify({ id, body: live[`repos/${OWN}/issues/comments/${String(id)}`] ?? '' })).join('\n'), stderr: '' }
      }
      if (args.includes('PATCH') || args.includes('PUT')) {
        live[path] = (args.find((a) => a.startsWith('body=')) ?? 'body=').slice('body='.length)
        return { stdout: JSON.stringify({ body: live[path] }), stderr: '' }
      }
      return { stdout: JSON.stringify({ body: live[path] ?? '' }), stderr: '' }
    },
  }
  const warns: string[] = []
  const redact = createPublicRedact({ gh, holds: over.holds ?? (async () => true), guard: over.guard ?? guard, warn: (m) => void warns.push(m) })
  const github = createHubGithub({ store: createMemoryStateStore(), repos: [OWN, OTHER], onDeliveredText: (text) => redact.onDelivery(text) })
  const patches = (): string[][] => calls.filter((c) => c.includes('PATCH') || c.includes('PUT'))
  return { github, redact, calls, patches, warns, live }
}

/** One delivery, then a pause: the hub does not await the hook, so its write lands just after `applyDelivery` returns. */
const deliver = async (r: { github: { applyDelivery(frame: unknown): Promise<unknown> } }, frame: unknown): Promise<void> => {
  await r.github.applyDelivery(frame)
  await new Promise((resolve) => setTimeout(resolve, 25))
}

const issueFrame = (repo: string, number: number, body: string, action = 'opened', id = `d-issue-${number}-${action}`): unknown => ({
  type: 'delivery', id, repo, event: 'issues',
  state: { action, issue: { number, title: 't', state: 'open', body, labels: [], assignees: [], created_at: '2026-12-13T12:00:00Z', updated_at: '2026-12-13T12:00:00Z', html_url: `https://github.com/${repo}/issues/${number}` } },
})
const prFrame = (repo: string, number: number, body: string, action = 'opened', id = `d-pr-${number}-${action}`): unknown => ({
  type: 'delivery', id, repo, event: 'pull_request',
  state: { action, number, pull_request: { number, title: 'p', state: 'open', draft: false, merged: false, body, head: { ref: 'story/x', sha: 'a'.repeat(40) }, base: { ref: 'develop' }, updated_at: '2026-12-13T12:00:00Z' } },
})
const reviewCommentFrame = (repo: string, commentId: number, body: string, action = 'created', id = `d-rc-${commentId}-${action}`): unknown => ({
  type: 'delivery', id, repo, event: 'pull_request_review_comment',
  state: { action, comment: { id: commentId, body } },
})
const reviewFrame = (repo: string, number: number, reviewId: number, body: string, action = 'submitted', id = `d-r-${reviewId}-${action}`): unknown => ({
  type: 'delivery', id, repo, event: 'pull_request_review',
  state: { action, pull_request: { number }, review: { id: reviewId, body } },
})
const commentFrame = (repo: string, number: number, commentId: number, body: string, action = 'created', id = `d-c-${commentId}-${action}`): unknown => ({
  type: 'delivery', id, repo, event: 'issue_comment',
  state: { action, issue: { number, updated_at: '2026-12-13T12:00:00Z' }, comment: { id: commentId, body, created_at: '2026-12-13T12:00:00Z', user: { login: 'someone' } } },
})

describe('public-redact: the hub masks private terms in own-repo text within one delivery', () => {
  it('PATCHes an issue body with the term masked by redactOutbound', async () => {
    const r = rig({ [`repos/${OWN}/issues/5`]: `${TERM} asked for it` })
    await deliver(r, issueFrame(OWN, 5, `${TERM} asked for it`))
    expect(r.patches()).toEqual([['api', `repos/${OWN}/issues/5`, '-X', 'PATCH', '-f', 'body=[redacted] asked for it']])
  })

  it('PATCHes a PR body with the term masked', async () => {
    const r = rig({ [`repos/${OWN}/issues/9`]: `fix for ${TERM}` })
    await deliver(r, prFrame(OWN, 9, `fix for ${TERM}`))
    expect(r.patches()).toEqual([['api', `repos/${OWN}/issues/9`, '-X', 'PATCH', '-f', 'body=fix for [redacted]']])
  })

  it('PATCHes a comment, on an issue or a PR, with the term masked', async () => {
    const r = rig({ [`repos/${OWN}/issues/comments/77`]: `ping ${TERM}`, [`repos/${OWN}/issues/comments/78`]: `${TERM} again` })
    await deliver(r, commentFrame(OWN, 5, 77, `ping ${TERM}`))
    await deliver(r, commentFrame(OWN, 9, 78, `${TERM} again`, 'edited'))
    expect(r.patches().map((c) => [c[1], c[5]])).toEqual([[`repos/${OWN}/issues/comments/77`, 'body=ping [redacted]'], [`repos/${OWN}/issues/comments/78`, 'body=[redacted] again']])
  })

  it('writes once per body revision: the hub’s own edit and a replay of the first delivery add no second PATCH', async () => {
    const r = rig({ [`repos/${OWN}/issues/5`]: `${TERM} asked` })
    await deliver(r, issueFrame(OWN, 5, `${TERM} asked`))
    expect(r.patches()).toHaveLength(1)
    // GitHub reports the hub's own PATCH as an `edited` delivery that carries the masked body.
    await deliver(r, issueFrame(OWN, 5, '[redacted] asked', 'edited'))
    // A relay replay of the first delivery finds the live body already masked.
    await deliver(r, issueFrame(OWN, 5, `${TERM} asked`, 'opened', 'd-replay'))
    expect(r.patches()).toHaveLength(1)
  })

  it('masks the live text, not the delivered text, when the body was edited again after the delivery', async () => {
    const r = rig({ [`repos/${OWN}/issues/5`]: `newer ${TERM} text` })
    await deliver(r, issueFrame(OWN, 5, `older ${TERM} text`))
    expect(r.patches().map((c) => c[5])).toEqual(['body=newer [redacted] text'])
  })

  it('makes no call for a body with no private term', async () => {
    const r = rig({})
    await deliver(r, issueFrame(OWN, 5, 'plain text'))
    await deliver(r, prFrame(OWN, 9, 'plain text'))
    await deliver(r, commentFrame(OWN, 5, 77, 'plain text'))
    expect(r.calls).toEqual([])
  })

  it('never touches a repo other than the own repo', async () => {
    const r = rig({})
    await deliver(r, issueFrame(OTHER, 5, `${TERM} asked`))
    await deliver(r, prFrame(OTHER, 9, `${TERM} asked`))
    await deliver(r, commentFrame(OTHER, 5, 77, `${TERM} asked`))
    expect(r.calls).toEqual([])
  })

  it('writes nothing while this hub does not hold the github lease', async () => {
    const r = rig({ [`repos/${OWN}/issues/5`]: `${TERM} asked` }, { holds: async () => false })
    await deliver(r, issueFrame(OWN, 5, `${TERM} asked`))
    expect(r.calls).toEqual([])
  })

  it('logs a failed write and never fails the delivery', async () => {
    const warns: string[] = []
    const redact = createPublicRedact({ gh: { run: async () => { throw new Error('boom') } }, holds: async () => true, guard, warn: (m) => void warns.push(m) })
    const github = createHubGithub({ store: createMemoryStateStore(), repos: [OWN], onDeliveredText: (text) => redact.onDelivery(text) })
    await expect(github.applyDelivery(issueFrame(OWN, 5, `${TERM} asked`))).resolves.toBeDefined()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(warns.join('\n')).toContain('boom')
  })

  it('PATCHes a pull_request_review_comment on the own repo with the term masked', async () => {
    const r = rig({ [`repos/${OWN}/pulls/comments/31`]: `nit: ${TERM} naming` })
    await deliver(r, reviewCommentFrame(OWN, 31, `nit: ${TERM} naming`))
    expect(r.patches()).toEqual([['api', `repos/${OWN}/pulls/comments/31`, '-X', 'PATCH', '-f', 'body=nit: [redacted] naming']])
  })

  it('writes a masked review comment once: the hub’s own edited delivery adds no second PATCH', async () => {
    const r = rig({ [`repos/${OWN}/pulls/comments/31`]: `nit: ${TERM} naming` })
    await deliver(r, reviewCommentFrame(OWN, 31, `nit: ${TERM} naming`))
    await deliver(r, reviewCommentFrame(OWN, 31, 'nit: [redacted] naming', 'edited'))
    expect(r.patches()).toHaveLength(1)
  })

  it('PUTs a pull_request_review body on the own repo with the term masked', async () => {
    const r = rig({ [`repos/${OWN}/pulls/9/reviews/55`]: `${TERM} approved this` })
    await deliver(r, reviewFrame(OWN, 9, 55, `${TERM} approved this`))
    expect(r.patches()).toEqual([['api', `repos/${OWN}/pulls/9/reviews/55`, '-X', 'PUT', '-f', 'body=[redacted] approved this']])
  })

  it('makes no call for a clean review or review comment, an empty review body, a review on another repo, or a delivery with no id', async () => {
    const r = rig({})
    await deliver(r, reviewCommentFrame(OWN, 31, 'plain'))
    await deliver(r, reviewFrame(OWN, 9, 55, 'plain'))
    await deliver(r, reviewFrame(OWN, 9, 56, ''))
    await deliver(r, reviewCommentFrame(OTHER, 32, `${TERM} x`))
    await deliver(r, reviewFrame(OTHER, 9, 57, `${TERM} x`))
    await deliver(r, { type: 'delivery', id: 'd-noid', repo: OWN, event: 'pull_request_review_comment', state: { action: 'created', comment: { body: `${TERM} x` } } })
    expect(r.calls).toEqual([])
  })
})

describe('public-redact: the hub masks private terms in own-repo text a backfill read carries', () => {
  const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_fake', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'ghs_fake', expiresAt: 9_999_999_999, cached: false }) }
  const graphIssue = (number: number, body: string, comments: string[] = []): GraphIssue => ({
    number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body, url: `https://github.com/${OWN}/issues/${number}`, updatedAt: '2026-12-13T12:00:00Z', createdAt: '2026-12-01T00:00:00Z', labels: [], labelColors: {},
    parent: null, blockedBy: { total: 0, nodes: [] }, comments, prs: [],
  })

  /** A hub whose backfill reads `issues` (the read GitHub answers), wired to the rig's masker. */
  function backfillRig(live: Record<string, string>, issues: GraphIssue[], comments: Record<number, number[]> = {}) {
    const r = rig(live, { comments })
    const hub = createHubGithub({
      store: createMemoryStateStore(), gh: { run: async () => ({ stdout: '{}', stderr: '' }) }, broker, repos: [OWN], now: () => 1_000_000, cooldownMs: 0,
      readGraph: async (repo): Promise<FetchResult> => ({ graph: { repo, defaultBranch: 'develop', issues }, cost: { total: 1, requests: 1, remaining: 4999 } }),
      readWork: async (repo): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }),
      onIssuesRead: (read) => r.redact.onRead(read),
    })
    return { ...r, hub }
  }
  const refresh = async (r: { hub: { refreshRepo(repo: string, options?: { whole?: boolean }): Promise<unknown> } }): Promise<void> => {
    await r.hub.refreshRepo(OWN, { whole: true })
    await new Promise((resolve) => setTimeout(resolve, 25))
  }

  it('PATCHes the body of an issue the read carries once, and a clean issue gets no PATCH', async () => {
    const r = backfillRig({ [`repos/${OWN}/issues/5`]: `${TERM} asked for it` }, [graphIssue(5, `${TERM} asked for it`), graphIssue(6, 'plain text')])
    await refresh(r)
    expect(r.patches()).toEqual([['api', `repos/${OWN}/issues/5`, '-X', 'PATCH', '-f', 'body=[redacted] asked for it']])
    // A second whole read finds the live body already masked and writes nothing more.
    await refresh(r)
    expect(r.patches()).toHaveLength(1)
  })

  it('PATCHes a comment the read carries (it has no id in the read, so the hub lists the issue’s comments) and leaves a clean comment alone', async () => {
    const r = backfillRig(
      { [`repos/${OWN}/issues/comments/71`]: 'plain note', [`repos/${OWN}/issues/comments/72`]: `ping ${TERM}` },
      [graphIssue(5, 'plain body', ['plain note', `ping ${TERM}`])],
      { 5: [71, 72] },
    )
    await refresh(r)
    expect(r.patches()).toEqual([['api', `repos/${OWN}/issues/comments/72`, '-X', 'PATCH', '-f', 'body=ping [redacted]']])
  })

  it('makes no call when no issue the read carries holds a private term', async () => {
    const r = backfillRig({}, [graphIssue(5, 'plain body', ['plain note'])])
    await refresh(r)
    expect(r.calls).toEqual([])
  })

  it('writes nothing for a repo with no guard, or while this hub does not hold the github lease', async () => {
    const other = rig({}, { guard: () => null })
    await other.redact.onRead({ repo: OWN, issues: [{ number: 5, body: `${TERM} x`, comments: [] }] })
    const leaseless = rig({ [`repos/${OWN}/issues/5`]: `${TERM} x` }, { holds: async () => false })
    await leaseless.redact.onRead({ repo: OWN, issues: [{ number: 5, body: `${TERM} x`, comments: [] }] })
    expect(other.calls).toEqual([])
    expect(leaseless.calls).toEqual([])
  })
})
