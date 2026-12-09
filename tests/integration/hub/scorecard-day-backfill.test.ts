// docketship#4095: `POST /api/scorecard:backfill` with `sinceDays` writes the scorecard's day rows through the hub process, from the ledger rows, each repo's closed PRs (one search for
// the window) and the row log's day files. A real hub over a memory store and an in-memory SQLite database; `gh` is a fake. No test spawns `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { createNodeRowLogArchive, type ArchivedEntry } from '../../../packages/hub/src/rows/row-log-archive.ts'
import { startHubServer } from '../../../packages/hub/src/serve.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { fakeGitHub } from '../../helpers/fakes/github.ts'
import { tmpDir } from '../../helpers/tmp.ts'

const REPO = 'Acme/App'
const TOKEN = 'test-token'
const NOW = Date.parse('2026-11-24T12:00:00.000Z')
const WINDOW = '2026-11-09T00:00:00.000Z..2026-11-23T00:00:00.000Z'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const node = (number: number, extra: Record<string, unknown> = {}) => ({
  number,
  title: `PR ${number}`,
  body: `Closes #${number + 100}`,
  mergedAt: '2026-11-20T10:00:00Z',
  closedAt: '2026-11-20T10:00:00Z',
  closingIssuesReferences: { nodes: [] },
  head: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
  commits: { nodes: [{ commit: { parents: { totalCount: 1 }, authoredDate: '2026-11-19T10:00:00Z', authors: { nodes: [{ user: { login: 'dana-dev' } }, { user: { login: 'claude' } }] } } }] },
  ...extra,
})
/** The search answers by window: the repo's closed PRs, one list per page. The Revert is on an earlier page than the PR it reverts: the run applies the oldest close first. */
const PAGES: unknown[][] = [
  [node(9, { title: 'Revert "PR 5"', body: 'Reverts acme/app#5', mergedAt: '2026-11-21T10:00:00Z', closedAt: '2026-11-21T10:00:00Z' })],
  [node(5), node(6, { mergedAt: null })],
]
const line = (subject: string, at: string, section: string, need: string | null): ArchivedEntry => ({ at, subject, layer: 'core', kind: 'transition', host: 'hub', entry: { before: null, after: { section, need } } })
const HISTORY = [
  line('acme/app#7', '2026-11-20T12:00:00.000Z', 'needs-you', 'answer'),
  line('acme/app#7', '2026-11-20T12:40:00.000Z', 'running', null),
  line('acme/app#8', '2026-11-22T12:00:00.000Z', 'needs-you', 'answer'),
  // A wait that ends after `until` is neither counted nor held as open.
  line('acme/app#10', '2026-11-22T13:00:00.000Z', 'needs-you', 'answer'),
  line('acme/app#10', '2026-11-24T13:00:00.000Z', 'running', null),
]

async function startHub(options: { pages?: unknown[][] | 'unreadable' } = {}) {
  const hubStore = openHubStore({ path: ':memory:' })
  const record = (id: string, rule: string, number: number, at: string) => ({ id: `automation:${id}`, threadId: `pr:acme/app#${number}`, subject: '', rule, status: 'sent', data: { commandId: id, threadId: `pr:acme/app#${number}`, rule, key: 'sha-1', value: null, at, messageId: null } })
  hubStore.upsert('ledger', [record('a', 'auto-merge', 5, '2026-11-20T10:00:00Z'), record('b', 'fix', 6, '2026-11-19T11:00:00Z')])
  const archiveDir = tmpDir('scorecard-archive-')
  const archive = createNodeRowLogArchive(archiveDir, () => undefined)
  for (const entry of HISTORY) await archive.append(entry)
  const searched: string[] = []
  const gh = fakeGitHub({
    run: (args) => {
      const q = args.find((a) => a.startsWith('q='))
      if (q === undefined) return ''
      searched.push(q)
      if (options.pages === 'unreadable') return JSON.stringify({ data: { search: { nonsense: true } } })
      const page = Number(args.find((a) => a.startsWith('after='))?.slice('after='.length) ?? 0)
      const pages = q.includes(WINDOW) ? (options.pages ?? PAGES) : [[]]
      return JSON.stringify({ data: { search: { issueCount: 3, pageInfo: { hasNextPage: page + 1 < pages.length, endCursor: String(page + 1) }, nodes: pages[page] } } })
    },
  })
  const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: createMemoryStateStore(), repos: () => [REPO], log: () => undefined, hubStore, gh, now: () => NOW, rowLogArchiveDir: archiveDir, allowCommands: true })
  cleanups.push(() => hub.stop())
  const post = (body: unknown) => fetch(`${hub.url}/api/scorecard:backfill`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) })
  const days = () => hubStore.scorecard.days().map((d) => ({ ...d }))
  return { hubStore, post, days, searched }
}

describe('hub POST /api/scorecard:backfill with a window (docketship#4095)', () => {
  it('writes the day rows of the closed PRs and answer waits through the hub, and writes none on a second request', async () => {
    const { hubStore, post, days, searched } = await startHub()
    const body = { sinceDays: 14, until: '2026-11-23T00:00:00.000Z' }
    const first = await post(body)
    expect(first.status, await first.clone().text()).toBeLessThan(300)
    expect(await first.json()).toEqual({ read: 0, wrote: 0, dayRows: 4, failed: [] })
    expect(days()).toEqual([
      { repo: 'acme/app', day: '2026-11-20', metric: 'answer-time', hits: 0, total: 1, sumMs: 2_400_000 },
      { repo: 'acme/app', day: '2026-11-20', metric: 'fix-first-try', hits: 0, total: 1, sumMs: 0 },
      { repo: 'acme/app', day: '2026-11-20', metric: 'hands-off-merge', hits: 1, total: 1, sumMs: 0 },
      { repo: 'acme/app', day: '2026-11-20', metric: 'merge-reverted', hits: 1, total: 1, sumMs: 0 },
    ])
    // One search for the whole window, 14 days back from `until`, one call per page.
    expect(searched).toEqual([`q=repo:acme/app is:pr is:closed closed:${WINDOW}`, `q=repo:acme/app is:pr is:closed closed:${WINDOW}`])
    expect(hubStore.scorecard.facts('acme/app#8')).toEqual([{ name: 'answer-since', value: '2026-11-22T12:00:00.000Z' }])
    expect(hubStore.scorecard.facts('acme/app#10')).toEqual([])

    const second = await post(body)
    expect(await second.json()).toEqual({ read: 0, wrote: 0, dayRows: 0, failed: [] })
    expect(days()).toHaveLength(4)
  })

  it('names a repo it could not read, counts the rows it did write, and still answers 200', async () => {
    const { post } = await startHub({ pages: 'unreadable' })
    const res = await post({ sinceDays: 14, until: '2026-11-23T00:00:00.000Z' })
    expect(res.status).toBe(200)
    const answer = (await res.json()) as { dayRows: number; failed: string[] }
    expect(answer.failed).toHaveLength(1)
    expect(answer.failed[0]).toContain('acme/app')
    expect(answer.dayRows).toBe(1)
  })

  it('writes no day row under dryRun, and none when the request names no window', async () => {
    const { post, days, searched } = await startHub()
    expect(await (await post({ sinceDays: 14, dryRun: true })).json()).toEqual({ read: 0, wrote: 0, dayRows: 0, failed: [] })
    expect(await (await post({})).json()).toEqual({ read: 0, wrote: 0, dayRows: 0, failed: [] })
    expect(days()).toEqual([])
    expect(searched).toEqual([])
  })
})
