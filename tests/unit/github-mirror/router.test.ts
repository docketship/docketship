// #1133: the router reduces, saves, appends one change and notifies. The memory store makes it a pure component test.
import { describe, expect, it } from 'vitest'
import { createGithubMirror } from '../../../src/github-mirror/router.js'
import { createMemoryMirrorStore } from '../../helpers/memory-mirror-store.js'
import type { MirrorChange, MirrorIssue } from '../../../src/github-mirror/types.js'

const REPO = 'acme/app'

const issue = (number: number, over: Partial<MirrorIssue> = {}): MirrorIssue => ({
  number,
  title: `Issue ${number}`,
  state: 'open',
  stateReason: null,
  body: 'body',
  url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-10-29T11:00:00Z',
  labels: [],
  comments: [],
  ...over,
})

const issuePayload = (number: number, over: Record<string, unknown> = {}) => ({
  number,
  title: `Issue ${number}`,
  state: 'open',
  state_reason: null,
  body: 'body',
  html_url: `https://github.com/${REPO}/issues/${number}`,
  updated_at: '2026-10-29T12:00:00Z',
  labels: [],
  ...over,
})

describe('createGithubMirror (#1133)', () => {
  it('applies an edited issue, appends one change and notifies once', async () => {
    const store = createMemoryMirrorStore()
    await store.saveIssues(REPO, [issue(1)], [1], [])
    const mirror = createGithubMirror({ store })
    const seen: MirrorChange[] = []
    mirror.subscribe((change) => void seen.push(change))

    const result = await mirror.ingest({ id: 'd-1', repo: REPO, event: 'issues', action: 'edited', payload: { action: 'edited', issue: issuePayload(1, { title: 'Renamed' }) } })

    expect(result.applied).toBe(true)
    expect(result.needsBackfill).toBe(false)
    expect(result.change).toEqual({ repo: REPO, kind: 'issues', numbers: [1], removed: [] })
    expect((await mirror.issue(REPO, 1))?.title).toBe('Renamed')
    expect(seen).toEqual([result.change])
    expect((await mirror.readAfter(null)).map((entry) => entry.change)).toEqual([result.change])
  })

  it('returns applied false for an event with no reducer and writes nothing', async () => {
    const store = createMemoryMirrorStore()
    const mirror = createGithubMirror({ store })

    const result = await mirror.ingest({ id: 'd-2', repo: REPO, event: 'push', payload: {} })

    expect(result).toEqual({ applied: false, needsBackfill: false, change: null })
    expect(await mirror.readAfter(null)).toEqual([])
  })

  it('applies a pull_request edit to the PR set (#1136)', async () => {
    const store = createMemoryMirrorStore()
    await store.savePrs(REPO, [{ number: 7, title: 'Old', state: 'open', draft: false, headSha: 'a'.repeat(40), headRef: 'b', baseRef: 'develop', updatedAt: '2026-10-29T11:00:00Z', labels: [], checks: 'pending' }], [7], [])
    const mirror = createGithubMirror({ store })

    const result = await mirror.ingest({
      id: 'd-5',
      repo: REPO,
      event: 'pull_request',
      action: 'edited',
      payload: { action: 'edited', pull_request: { number: 7, title: 'Renamed', state: 'open', draft: false, merged: false, head: { sha: 'a'.repeat(40), ref: 'b' }, base: { ref: 'develop' }, updated_at: '2026-10-29T12:00:00Z', labels: [] } },
    })

    expect(result.change).toEqual({ repo: REPO, kind: 'prs', numbers: [7], removed: [] })
    expect((await mirror.prs(REPO))[0]?.title).toBe('Renamed')
  })

  it('applies an issue_comment created event to the issue set (#1137)', async () => {
    const store = createMemoryMirrorStore()
    await store.saveIssues(REPO, [issue(1)], [1], [])
    const mirror = createGithubMirror({ store })

    const result = await mirror.ingest({
      id: 'd-6',
      repo: REPO,
      event: 'issue_comment',
      action: 'created',
      payload: { action: 'created', issue: { number: 1, updated_at: '2026-10-29T12:00:00Z' }, comment: { id: 5, body: 'hello', user: { login: 'example-owner' } } },
    })

    expect(result.change).toEqual({ repo: REPO, kind: 'issues', numbers: [1], removed: [] })
    expect((await mirror.issue(REPO, 1))?.comments).toEqual([{ id: 5, body: 'hello', author: 'example-owner' }])
  })

  it('asks for a backfill when an issues event names an issue the mirror does not hold', async () => {
    const store = createMemoryMirrorStore()
    const mirror = createGithubMirror({ store })

    const result = await mirror.ingest({ id: 'd-3', repo: REPO, event: 'issues', action: 'edited', payload: { action: 'edited', issue: issuePayload(7) } })

    expect(result).toEqual({ applied: false, needsBackfill: true, change: null })
  })

  // docketship#2744: the hub's store keeps no decoded copy of a repo's issues, so a delivery that read the whole set would decode every issue of the repo.
  it('reads only the issues an issue event names, never the whole issue set (#2744)', async () => {
    const memory = createMemoryMirrorStore()
    await memory.saveIssues(REPO, [issue(1), issue(2), issue(3), issue(4)], [1, 2, 3, 4], [])
    const reads: string[] = []
    const store = {
      ...memory,
      loadIssues: async (repo: string) => { reads.push('all'); return memory.loadIssues(repo) },
      loadIssue: async (repo: string, number: number) => { reads.push(`#${number}`); return memory.loadIssue(repo, number) },
    }
    const mirror = createGithubMirror({ store })

    const edited = await mirror.ingest({ id: 'd-7', repo: REPO, event: 'issues', action: 'edited', payload: { action: 'edited', issue: issuePayload(2, { title: 'Renamed' }) } })
    const commented = await mirror.ingest({ id: 'd-8', repo: REPO, event: 'issue_comment', action: 'created', payload: { action: 'created', issue: { number: 3 }, comment: { id: 9, body: 'hi' } } })
    const linked = await mirror.ingest({ id: 'd-9', repo: REPO, event: 'sub_issues', action: 'sub_issue_added', payload: { action: 'sub_issue_added', parent_issue: { number: 1 }, sub_issue: { number: 4 } } })
    const blocked = await mirror.ingest({ id: 'd-10', repo: REPO, event: 'issue_dependencies', action: 'blocked_by_added', payload: { action: 'blocked_by_added', blocked_issue: { number: 2 }, blocking_issue: { number: 3, state: 'open' } } })
    const opened = await mirror.ingest({ id: 'd-11', repo: REPO, event: 'issues', action: 'opened', payload: { action: 'opened', issue: issuePayload(5) } })

    expect(reads).toEqual(['#2', '#3', '#1', '#4', '#2', '#3', '#5'])
    expect([edited, commented, linked, blocked, opened].map((r) => r.change?.numbers)).toEqual([[2], [3], [1, 4], [2], [5]])
    expect((await memory.loadIssue(REPO, 2))?.title).toBe('Renamed')
    expect((await memory.loadIssue(REPO, 2))?.blockedBy).toEqual([{ number: 3, state: 'open' }])
    expect((await memory.loadIssue(REPO, 1))?.subIssues?.map((child) => child.number)).toEqual([4])
    expect((await memory.loadIssue(REPO, 4))?.parent?.number).toBe(1)
    expect((await memory.loadIssues(REPO)).map((i) => i.number)).toEqual([1, 2, 3, 4, 5])
  })
})
