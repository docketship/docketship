// #1141: a consumer that imports only the public component API. If this test needs a picker, transport or store
// import, the boundary has leaked.
import { describe, expect, it } from 'vitest'
import { createGithubMirror } from '../../../src/github-mirror/router.js'
import { createMemoryMirrorStore } from '../../helpers/memory-mirror-store.js'

const REPO = 'acme/app'

const issuePayload = (number: number, over: Record<string, unknown> = {}) => ({
  number,
  title: `Issue ${number}`,
  state: 'open',
  state_reason: null,
  body: '',
  html_url: `https://github.com/${REPO}/issues/${number}`,
  updated_at: '2026-10-29T12:00:00Z',
  labels: [],
  ...over,
})

describe('GithubMirror public contract (#1141)', () => {
  it('ingests issue, comment and PR webhooks and serves them back through the public API', async () => {
    const store = createMemoryMirrorStore()
    const mirror = createGithubMirror({ store })
    const changes: string[] = []
    mirror.subscribe((change) => void changes.push(change.kind))

    await mirror.ingest({ id: 'd-1', repo: REPO, event: 'issues', action: 'opened', payload: { action: 'opened', issue: issuePayload(1) } })
    const edited = await mirror.ingest({ id: 'd-2', repo: REPO, event: 'issues', action: 'edited', payload: { action: 'edited', issue: issuePayload(1, { title: 'Renamed' }) } })
    expect(edited.applied).toBe(true)
    expect((await mirror.issue(REPO, 1))?.title).toBe('Renamed')

    await mirror.ingest({
      id: 'd-3',
      repo: REPO,
      event: 'issue_comment',
      payload: { action: 'created', issue: { number: 1 }, comment: { id: 9, body: 'note', user: { login: 'example-owner' } } },
    })
    expect((await mirror.issue(REPO, 1))?.comments).toEqual([{ id: 9, body: 'note', author: 'example-owner' }])

    await mirror.ingest({
      id: 'd-4',
      repo: REPO,
      event: 'pull_request',
      action: 'opened',
      payload: {
        action: 'opened',
        pull_request: { number: 7, title: 'PR 7', state: 'open', draft: false, merged: false, head: { sha: 'a'.repeat(40), ref: 'b' }, base: { ref: 'develop' }, updated_at: '2026-10-29T12:00:00Z', labels: [] },
      },
    })
    // docketship#4552: one finished run cannot prove the PR's other runs passed, so the PR keeps its checks and the delivery asks for a read.
    const finished = await mirror.ingest({
      id: 'd-5',
      repo: REPO,
      event: 'check_run',
      payload: { action: 'completed', check_run: { head_sha: 'a'.repeat(40), status: 'completed', conclusion: 'success', pull_requests: [{ number: 7 }] } },
    })
    expect(finished).toMatchObject({ applied: true, needsBackfill: true })
    expect((await mirror.prs(REPO))[0]).toMatchObject({ number: 7, checks: 'unknown' })

    expect(changes).toEqual(['issues', 'issues', 'issues', 'prs', 'prs'])
    expect((await mirror.readAfter(null)).map((entry) => entry.change.kind)).toEqual(changes)
  })

  it('returns applied false for an event with no reducer, without writing', async () => {
    const mirror = createGithubMirror({ store: createMemoryMirrorStore() })
    expect(await mirror.ingest({ id: 'd-6', repo: REPO, event: 'push', payload: {} })).toEqual({ applied: false, needsBackfill: false, change: null })
  })
})