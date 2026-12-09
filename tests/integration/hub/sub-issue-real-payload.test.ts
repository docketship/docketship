// 2026-11-09: GitHub's own `sub_issues` payloads (tests/fixtures/github-webhooks, captured for docketship#2758 linked under #2389) go through the relay's frame building and the hub's applyDelivery.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { deliveryFrame } from '../../../relay/src/frame.js'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { webhookState } from '../../../src/github-mirror/webhook.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue } from '../../../src/github-mirror/types.js'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import type { FetchResult, IssueRead } from '../../../src/producer/issue-graph/fetch.js'
import type { GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import type { RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.js'
import type { GitHubPort } from '../../../src/ports/types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'

const REPO = 'docketship/docketship'
const EPIC = 2389
const CHILD = 2758
const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_fake', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'ghs_fake', expiresAt: 9_999_999_999, cached: false }) }
const payload = (name: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(`../../fixtures/github-webhooks/${name}.json`, import.meta.url), 'utf8')) as Record<string, unknown>
const held = (number: number, updatedAt: string): MirrorIssue => ({ number, title: `Issue ${number}`, state: 'open', stateReason: null, body: '', url: `https://github.com/${REPO}/issues/${number}`, updatedAt, labels: [], comments: [] })

/** What the relay does with a webhook body: capture the state patch, build the frame, send it as JSON. */
function relayFrame(id: string, event: string, raw: Record<string, unknown>): unknown {
  const state = webhookState(event, raw)
  return JSON.parse(deliveryFrame({ id, repo: REPO, event, ...(state === null ? {} : { state }) }))
}

describe('GitHub sub_issues payloads for a story linked under an epic', () => {
  for (const name of ['sub-issues-parent_issue_added', 'sub-issues-sub_issue_added']) {
    it(`${name}: the held child gets its parent and the held epic lists the child`, async () => {
      const raw = payload(name)
      const child = (raw.sub_issue as { number: number }).number
      const store = createMemoryStateStore()
      const mirror = createStateStoreMirrorStore({ store })
      await mirror.saveIssues(REPO, [held(EPIC, '2026-11-08T00:14:42Z'), held(child, '2026-11-09T23:48:34Z')], [EPIC, child], [])
      await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
      const gh: Pick<GitHubPort, 'run'> = { run: async () => ({ stdout: '{}', stderr: '' }) }
      const logs: string[] = []
      const github = createHubGithub({ store, gh, broker, repos: [REPO], now: () => 1_000_000, cooldownMs: 60_000_000, log: (line: string) => logs.push(line) })
      const outcome = await github.applyDelivery(relayFrame('d1', 'sub_issues', raw))
      const issues = await mirror.loadIssues(REPO)
      expect(logs).toEqual([])
      expect(outcome.applied).toBe(true)
      expect(issues.find((issue) => issue.number === child)?.parent?.number).toBe(EPIC)
      expect(issues.find((issue) => issue.number === EPIC)?.subIssues?.map((sub) => sub.number)).toEqual([child])
    })
  }
  it('issues opened, sub_issue_added, parent_issue_added, issues labeled in GitHub\'s order (the child is not held before opened)', async () => {
    const added = payload('sub-issues-sub_issue_added')
    const parentAdded = payload('sub-issues-parent_issue_added')
    const issue = parentAdded.sub_issue as Record<string, unknown>
    const store = createMemoryStateStore()
    const mirror = createStateStoreMirrorStore({ store })
    await mirror.saveIssues(REPO, [held(EPIC, '2026-11-08T00:14:42Z')], [EPIC], [])
    await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    const calls: string[][] = []
    const gh: Pick<GitHubPort, 'run'> = {
      async run(args) {
        const path = args.at(-1) ?? ''
        calls.push([path])
        return { stdout: path.includes('/issues?since=') ? `HTTP/2.0 200 OK\r\netag: "e1"\r\n\r\n${JSON.stringify([{ number: CHILD, updated_at: '2026-11-09T23:48:35Z' }])}` : '{}', stderr: '' }
      },
    }
    const logs: string[] = []
    const gi = (number: number, updatedAt: string): GraphIssue => ({ number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body: '', url: `https://github.com/${REPO}/issues/${number}`, updatedAt, createdAt: '2026-11-01T00:00:00Z', labels: [], labelColors: {}, parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [] })
    const github = createHubGithub({
      store, gh, broker, repos: [REPO], now: () => 1_000_000, cooldownMs: 0, log: (line: string) => logs.push(line),
      readGraph: async (repo): Promise<FetchResult> => ({ graph: { repo, defaultBranch: 'develop', issues: [gi(EPIC, '2026-11-08T00:14:42Z'), gi(CHILD, '2026-11-09T23:48:35Z')] }, cost: { total: 1, requests: 1, remaining: 4999 } }),
      readWork: async (repo): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }),
      readIssue: async (_repo, number): Promise<IssueRead> => { await new Promise((resolve) => setTimeout(resolve, 15)); return { kind: 'issue', issue: gi(number, '2026-11-09T23:48:35Z') } },
    })
    const base = { repository: { full_name: REPO } }
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    const pending = [github.applyDelivery(relayFrame('d1', 'issues', { ...base, action: 'opened', issue }))]
    await wait(5)
    pending.push(github.applyDelivery(relayFrame('d2', 'sub_issues', added)))
    await wait(5)
    pending.push(github.applyDelivery(relayFrame('d3', 'sub_issues', parentAdded)))
    await wait(30)
    pending.push(github.applyDelivery(relayFrame('d4', 'issues', { ...base, action: 'labeled', issue })))
    await Promise.all(pending)
    const issues = await mirror.loadIssues(REPO)
    expect(issues.find((i) => i.number === CHILD)?.parent?.number).toBe(EPIC)
  })
  it('a sub_issues frame from a relay that sent no state patch is logged once and repaired by a whole read', async () => {
    const store = createMemoryStateStore()
    const mirror = createStateStoreMirrorStore({ store })
    await mirror.saveIssues(REPO, [held(EPIC, '2026-11-08T00:14:42Z'), held(CHILD, '2026-11-09T23:48:34Z')], [EPIC, CHILD], [])
    await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    const gh: Pick<GitHubPort, 'run'> = { run: async () => ({ stdout: '{}', stderr: '' }) }
    const logs: string[] = []
    const gi = (number: number, parent: number | null): GraphIssue => ({ number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body: '', url: `https://github.com/${REPO}/issues/${number}`, updatedAt: '2026-11-09T23:48:36Z', createdAt: '2026-11-01T00:00:00Z', labels: [], labelColors: {}, parent: parent === null ? null : { number: parent, state: 'OPEN', labels: [] }, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [] })
    const github = createHubGithub({
      store, gh, broker, repos: [REPO], now: () => 1_000_000, cooldownMs: 0, log: (line: string) => logs.push(line),
      readGraph: async (repo): Promise<FetchResult> => ({ graph: { repo, defaultBranch: 'develop', issues: [gi(EPIC, null), gi(CHILD, EPIC)] }, cost: { total: 1, requests: 1, remaining: 4999 } }),
      readWork: async (repo): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }),
    })
    const bare = (id: string) => ({ type: 'delivery', id, repo: REPO, event: 'sub_issues' })
    await github.applyDelivery(bare('d1'))
    await github.applyDelivery(bare('d2'))
    expect((await mirror.loadIssues(REPO)).find((i) => i.number === CHILD)?.parent?.number).toBe(EPIC)
    expect(logs.filter((line) => line.includes('carries no state'))).toHaveLength(1)
  })
  it('a frame that is not a delivery frame is logged', async () => {
    const store = createMemoryStateStore()
    const logs: string[] = []
    const github = createHubGithub({ store, repos: [REPO], now: () => 1_000_000, log: (line: string) => logs.push(line) })
    await github.applyDelivery({ type: 'delivery', repo: REPO })
    expect(logs.filter((line) => line.includes('not a delivery frame'))).toHaveLength(1)
  })
  it('fixture child is the story from the live run', () => {
    expect((payload('sub-issues-parent_issue_added').sub_issue as { number: number }).number).toBe(CHILD)
  })
})

// docketship#5065: the same captured payloads with one end moved to another repo, which GitHub names in `repository_url`.
describe('GitHub sub_issues payloads for a link across repos', () => {
  const OTHER = 'docketship/other'
  const movedTo = (issue: unknown): Record<string, unknown> => ({ ...(issue as Record<string, unknown>), repository_url: `https://api.github.com/repos/${OTHER}` })

  async function hubHolding(numbers: number[]) {
    const store = createMemoryStateStore()
    const mirror = createStateStoreMirrorStore({ store })
    await mirror.saveIssues(REPO, numbers.map((number) => held(number, '2026-11-08T00:14:42Z')), numbers, [])
    await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    const gh: Pick<GitHubPort, 'run'> = { run: async () => ({ stdout: 'HTTP/2.0 200 OK\r\netag: "e1"\r\n\r\n[]', stderr: '' }) }
    const issueReads: number[] = []
    const github = createHubGithub({
      store, gh, broker, repos: [REPO], now: () => 1_000_000, cooldownMs: 60_000_000,
      readGraph: async (repo): Promise<FetchResult> => ({ graph: { repo, defaultBranch: 'develop', issues: [] }, cost: { total: 1, requests: 1, remaining: 4999 } }),
      readWork: async (repo): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }),
      readIssue: async (_repo, number): Promise<IssueRead> => {
        issueReads.push(number)
        return { kind: 'gone' }
      },
    })
    return { github, mirror, issueReads }
  }

  it('parent_issue_added from another repo gives the child no parent and the same-numbered local issue no child', async () => {
    const raw = payload('sub-issues-parent_issue_added')
    const h = await hubHolding([EPIC, CHILD])

    await h.github.applyDelivery(relayFrame('d1', 'sub_issues', { ...raw, parent_issue: movedTo(raw.parent_issue) }))

    const issues = await h.mirror.loadIssues(REPO)
    expect(issues.find((issue) => issue.number === CHILD)?.parent).toBeNull()
    expect(issues.find((issue) => issue.number === EPIC)?.subIssues).toBeUndefined()
  })

  it('sub_issue_added of a child in another repo lists it with its repo and leaves the same-numbered local issue alone', async () => {
    const raw = payload('sub-issues-sub_issue_added')
    const h = await hubHolding([EPIC, CHILD])

    await h.github.applyDelivery(relayFrame('d1', 'sub_issues', { ...raw, sub_issue: movedTo(raw.sub_issue) }))

    const issues = await h.mirror.loadIssues(REPO)
    expect(issues.find((issue) => issue.number === CHILD)?.parent).toBeUndefined()
    expect(issues.find((issue) => issue.number === EPIC)?.subIssues?.map((sub) => [sub.number, sub.repo])).toEqual([[CHILD, OTHER]])
  })

  it('with the epic not held, a child in another repo is not read back as the local issue of its number', async () => {
    const raw = payload('sub-issues-sub_issue_added')
    const h = await hubHolding([CHILD])

    await h.github.applyDelivery(relayFrame('d1', 'sub_issues', { ...raw, sub_issue: movedTo(raw.sub_issue) }))

    expect(h.issueReads).toEqual([])
  })
})
