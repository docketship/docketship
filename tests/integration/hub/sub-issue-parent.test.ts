// A story created and linked under an epic within seconds: GitHub sends `issues opened`, then `sub_issues` `sub_issue_added` and `parent_issue_added`, in any order. After every order the held child has its `parent`.
import { describe, expect, it } from 'vitest'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue } from '../../../src/github-mirror/types.js'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import type { GitHubPort } from '../../../src/ports/types.js'
import type { FetchResult, IssueRead } from '../../../src/producer/issue-graph/fetch.js'
import type { GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import type { RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'

const REPO = 'acme/app'
const EPIC = 5
const CHILD = 9
const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_fake', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'ghs_fake', expiresAt: 9_999_999_999, cached: false }) }
const url = (number: number): string => `https://github.com/${REPO}/issues/${number}`

const held = (number: number, updatedAt: string): MirrorIssue => ({ number, title: `Issue ${number}`, state: 'open', stateReason: null, body: '', url: url(number), updatedAt, labels: [], comments: [] })
const graphIssue = (number: number, updatedAt: string, parent: number | null): GraphIssue => ({
  number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body: '', url: url(number), updatedAt, createdAt: '2026-11-01T00:00:00Z', labels: [], labelColors: {},
  parent: parent === null ? null : { number: parent, state: 'OPEN', labels: [] }, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [],
})

const opened = { type: 'delivery', id: 'd-opened', repo: REPO, event: 'issues', state: { action: 'opened', issue: { number: CHILD, title: 'New', state: 'open', html_url: url(CHILD), updated_at: '2026-11-09T18:15:00Z' } } }
const sub = (id: string, action: string) => ({
  type: 'delivery', id, repo: REPO, event: 'sub_issues',
  state: { action, sub_issue: { number: CHILD, updated_at: '2026-11-09T18:15:04Z' }, parent_issue: { number: EPIC, updated_at: '2026-11-09T18:15:04Z' } },
})

/** `linked` is what GitHub answers: a one-issue read made before the link carries no parent. */
async function setup(options: { linkedAtRead: boolean; gate?: boolean; cooldownMs?: number }) {
  let release = (): void => undefined
  let reading = Promise.resolve()
  let onRead = (): void => undefined
  const gate = options.gate === true ? new Promise<void>((resolve) => { release = resolve }) : Promise.resolve()
  if (options.gate === true) reading = new Promise<void>((resolve) => { onRead = resolve })
  const store = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store })
  await mirror.saveIssues(REPO, [held(EPIC, '2026-11-04T08:00:00Z'), held(8, '2026-11-04T09:00:00Z')], [EPIC, 8], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  const issueReads: number[] = []
  let linked = options.linkedAtRead
  let listing = true
  const gh: Pick<GitHubPort, 'run'> = {
    async run(args) {
      const path = args.at(-1) ?? ''
      const listed = listing ? [{ number: CHILD, updated_at: '2026-11-09T18:15:02Z' }] : []
      return { stdout: path.includes('/issues?since=') ? `HTTP/2.0 200 OK\r\netag: "e1"\r\n\r\n${JSON.stringify(listed)}` : '{}', stderr: '' }
    },
  }
  const github = createHubGithub({
    store, gh, broker, repos: [REPO], now: () => 1_000_000, cooldownMs: options.cooldownMs ?? 0,
    readGraph: async (repo): Promise<FetchResult> => ({ graph: { repo, defaultBranch: 'develop', issues: [graphIssue(EPIC, '2026-11-04T08:00:00Z', null), graphIssue(8, '2026-11-04T09:00:00Z', null), graphIssue(CHILD, '2026-11-09T18:15:00Z', EPIC)] }, cost: { total: 1, requests: 1, remaining: 4999 } }),
    readWork: async (repo): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }),
    readIssue: async (_repo, number): Promise<IssueRead> => {
      issueReads.push(number)
      // GitHub answers with what it holds when the read starts; a gated read then waits before the answer arrives.
      const parent = linked && number === CHILD ? EPIC : null
      onRead()
      await gate
      return { kind: 'issue', issue: graphIssue(number, '2026-11-09T18:15:02Z', parent) }
    },
  })
  return { github, mirror, issueReads, release, reading, link: (): void => { linked = true }, hideChild: (): void => { listing = false } }
}
const parentOfChild = async (mirror: ReturnType<typeof createStateStoreMirrorStore>) => (await mirror.loadIssues(REPO)).find((issue) => issue.number === CHILD)?.parent?.number

describe('a story linked under an epic right after it opens', () => {
  it('issues opened, then sub_issue_added, then parent_issue_added (the one-issue read ran before the link)', async () => {
    const h = await setup({ linkedAtRead: false })
    await h.github.applyDelivery(opened)
    await h.github.applyDelivery(sub('d-sub', 'sub_issue_added'))
    await h.github.applyDelivery(sub('d-parent', 'parent_issue_added'))
    expect(await parentOfChild(h.mirror)).toBe(EPIC)
  })

  it('sub_issue_added and parent_issue_added before issues opened (the one-issue read ran after the link)', async () => {
    const h = await setup({ linkedAtRead: true })
    await h.github.applyDelivery(sub('d-sub', 'sub_issue_added'))
    await h.github.applyDelivery(sub('d-parent', 'parent_issue_added'))
    await h.github.applyDelivery(opened)
    expect(await parentOfChild(h.mirror)).toBe(EPIC)
  })

  it('the sub_issues deliveries arrive while the backfill that issues opened started is still reading', async () => {
    const h = await setup({ linkedAtRead: false, gate: true })
    const first = h.github.applyDelivery(opened)
    await h.reading
    h.link()
    const links = [h.github.applyDelivery(sub('d-sub', 'sub_issue_added')), h.github.applyDelivery(sub('d-parent', 'parent_issue_added'))]
    await new Promise((resolve) => setTimeout(resolve, 20))
    h.release()
    await Promise.all([first, ...links])
    expect(await parentOfChild(h.mirror)).toBe(EPIC)
  })

  it('a sub_issues delivery for a child the mirror does not hold reads that child back even inside the repo read window', async () => {
    const h = await setup({ linkedAtRead: true, cooldownMs: 60_000 })
    h.hideChild()
    await h.github.refreshRepo(REPO)
    const reads = h.issueReads.length
    await h.github.applyDelivery(sub('d-sub', 'sub_issue_added'))
    expect(await parentOfChild(h.mirror)).toBe(EPIC)
    expect(h.issueReads.slice(reads)).toEqual([CHILD])
  })

  it('a parent_issue_added delivery applies like sub_issue_added with no read', async () => {
    const h = await setup({ linkedAtRead: false })
    await h.github.applyDelivery(opened)
    const reads = h.issueReads.length
    await h.github.applyDelivery(sub('d-parent', 'parent_issue_added'))
    expect(await parentOfChild(h.mirror)).toBe(EPIC)
    expect(h.issueReads.length).toBe(reads)
  })

  it('a whole repair read gives a held child with no parent key its parent back', async () => {
    const h = await setup({ linkedAtRead: false })
    await h.mirror.saveIssues(REPO, [...(await h.mirror.loadIssues(REPO)), held(CHILD, '2026-11-09T18:15:00Z')], [CHILD], [])
    await h.github.refreshRepo(REPO, { whole: true })
    expect(await parentOfChild(h.mirror)).toBe(EPIC)
  })
})

describe('deliveries for one repo that arrive together', () => {
  // 2026-11-09: serve.ts hands each relay delivery to applyDelivery without waiting, and each one loads the repo's issue list, changes one issue and saves the whole list.
  // Two deliveries in flight at once lost one write: #2710 opened at 19:48:35Z and was linked under #2396 at 19:48:37Z, and the hub held it with no parent.
  it('keeps both writes when two issues open at the same moment', async () => {
    const h = await setup({ linkedAtRead: false, cooldownMs: 60_000_000 })
    const openedN = (n: number) => ({ ...opened, id: `d-${n}`, state: { action: 'opened', issue: { number: n, title: `New ${n}`, state: 'open', html_url: url(n), updated_at: '2026-11-09T18:15:00Z' } } })
    await Promise.all([h.github.applyDelivery(openedN(20)), h.github.applyDelivery(openedN(21)), h.github.applyDelivery(openedN(22))])
    const numbers = (await h.mirror.loadIssues(REPO)).map((issue) => issue.number)
    expect(numbers).toEqual(expect.arrayContaining([20, 21, 22]))
  })

  it('keeps the parent when issues opened and both link deliveries are in flight together', async () => {
    const h = await setup({ linkedAtRead: false, cooldownMs: 60_000_000 })
    await Promise.all([h.github.applyDelivery(opened), h.github.applyDelivery(sub('d-sub', 'sub_issue_added')), h.github.applyDelivery(sub('d-parent', 'parent_issue_added'))])
    expect(await parentOfChild(h.mirror)).toBe(EPIC)
  })
})

describe('a delivery queued behind a slow gap read', () => {
  // 2026-11-09: #2730's opened delivery started a gap read inside the repo's delivery queue; its two link deliveries waited behind that read, and a hub restart 80 s
  // later dropped them, so the story kept no parent. The queue now holds a delivery only while it applies; the gap read runs after the queue moves on.
  it('applies the link deliveries while the gap read that issues opened started is still reading', async () => {
    const h = await setup({ linkedAtRead: false, gate: true })
    const openedDone = h.github.applyDelivery(opened)
    await h.reading
    let linked = false
    const subDone = h.github.applyDelivery(sub('d-sub', 'sub_issue_added')).then(() => { linked = true })
    await Promise.race([subDone, new Promise((resolve) => setTimeout(resolve, 200))])
    expect(linked).toBe(true)
    expect(await parentOfChild(h.mirror)).toBe(EPIC)
    h.release()
    await openedDone
    expect(await parentOfChild(h.mirror)).toBe(EPIC)
  })
})
