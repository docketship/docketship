// docketship#2873: the hub rebuilt, cloned and froze every page row on each compute, and the live feed recomputes about once a second while threads run. The rows service now keeps the
// last compute's rows: the queue decoration and the role gate keep their copy while its derived row and presentation hold, and `buildPageRows` reuses each row whose inputs held.
// Through the hub app: a thread change builds one row, a queue change builds the rows it moved, and the served rows equal a fresh hub's over the same state.
import type { ThreadSchema } from '@docketship/contracts'
import type { z } from 'zod'
import { describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore, type RowsOptions } from '../../../packages/hub/src/index.ts'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorMeta, MirrorPr } from '../../../src/github-mirror/types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'

const REPO = 'acme/app'
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }
const NOW = new Date('2026-11-05T12:00:00Z')
const iso = (text: string): string => new Date(text).toISOString()
const b64 = (text: string): string => Buffer.from(text).toString('base64url')

const issue = (number: number, labels: string[]): MirrorIssue => ({
  number, title: `Story ${number}`, state: 'open', stateReason: null, body: `A paragraph about story ${number}.\n\n## Done when\n- [ ] it works (${number})\n`,
  url: `https://github.com/${REPO}/issues/${number}`, updatedAt: '2026-11-04T08:00:00Z', createdAt: '2026-11-01T08:00:00Z', labels: labels.map((name) => ({ name, color: '0e8a16' })), comments: [],
})
const pr = (number: number, checks: 'success' | 'failure'): MirrorPr => ({
  number, title: `feat: ${number}`, state: 'open', draft: false, baseRef: 'develop', headRef: `story/${number}-x`, headSha: 'a'.repeat(40), updatedAt: '2026-11-04T09:00:00Z', labels: [], checks,
  ext: { url: `https://github.com/${REPO}/pull/${number}`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: [], filesTruncated: false, author: 'dana-dev', authorIsBot: false },
})
const ISSUES = [...Array.from({ length: 200 }, (_, i) => issue(i + 1, ['story', 'approved'])), issue(900, ['epic'])]
const PRS = Array.from({ length: 20 }, (_, i) => pr(500 + i, i % 4 === 0 ? 'failure' : 'success'))

type AgentThread = z.infer<typeof ThreadSchema>
const agentThread = (story: number, over: Partial<AgentThread> = {}): AgentThread => ({
  threadId: `dk.${b64(`story:${REPO}#${story}`)}.000${story}`, title: `Work story ${story}`, projectId: 'p1', createdAt: iso('2026-11-05T11:00:00Z'), updatedAt: iso('2026-11-05T11:55:00Z'),
  settledAt: null, archivedAt: null, deletedAt: null, branch: `story/${story}`, worktreePath: '/tmp/wt', parentThreadId: null,
  runs: [{ status: 'running', ordinal: 1, requestedAt: iso('2026-11-05T11:00:30Z'), runId: `run-${story}` }],
  messages: [
    { id: `a${story}`, role: 'assistant', createdAt: iso('2026-11-05T11:57:00Z'), text: 'Writing the failing test.', streaming: false, createdBy: null },
    { id: `m${story}`, role: 'user', createdAt: iso('2026-11-05T11:00:10Z'), text: `Work story ${story}`, streaming: false, createdBy: null },
  ],
  openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null, ...over,
})

interface RowsService {
  find(params: { query: Record<string, unknown> }): Promise<{ data: PageRow[] }>
  lastBuild(): { built: number; rows: number }
}

const world = async (queue: { keys: string[] }) => {
  const state = createMemoryStateStore()
  const mirrorStore = createStateStoreMirrorStore({ store: state })
  await mirrorStore.saveIssues(REPO, [...ISSUES], ISSUES.map((i) => i.number), [])
  await mirrorStore.savePrs(REPO, [...PRS], PRS.map((p) => p.number), [])
  await mirrorStore.saveMeta(REPO, META)
  const threadStore = createMemoryThreadStore()
  const threads = [agentThread(10), agentThread(20), agentThread(30)]
  await threadStore.replace('beta', { bootId: 'b1', lastSeq: 1, stale: false, threads })
  const rows: RowsOptions = {
    now: () => NOW,
    projects: () => [{ dir: '/work/app', repo: REPO }],
    roleGate: { cachedRefusal: (op: string) => (op === 'fix' ? 'fix needs the maintainer role' : null) },
    viewer: () => ({ login: 'example-owner', role: 'maintainer' as const }),
    startQueue: () => queue.keys,
  }
  /** A hub app over this world's mirror and threads; a second call builds a fresh hub over the same state. */
  const app = (): RowsService => {
    const github = createHubGithub({ store: state, repos: [REPO] })
    const link = createAgentLink({ store: threadStore, timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
    return createHubApp({ token: 'test-token', version: '1', github, link, rows }).service('api/rows') as unknown as RowsService
  }
  return { threadStore, threads, app }
}

const all = async (service: RowsService): Promise<PageRow[]> => (await service.find({ query: { $limit: 5000 } })).data

describe('the rows service builds only the page rows whose inputs moved (#2873)', () => {
  it('builds 1 row after one thread reports an open tool, and serves what a fresh hub serves', async () => {
    const queue = { keys: [`story:${REPO}#5`] }
    const w = await world(queue)
    const service = w.app()
    const first = await all(service)
    expect(first.length).toBeGreaterThan(200)
    expect(service.lastBuild()).toEqual({ built: first.length, rows: first.length })
    expect(first.find((r) => r.key === `story:${REPO}#5`)?.presentation.label).toMatch(/^Queued/)
    expect(first.some((r) => r.presentation.actions.some((a) => a.op === 'start-now'))).toBe(true)
    expect(first.some((r) => r.presentation.actions.some((a) => a.op === 'fix' && a.disabled !== undefined))).toBe(true)

    const moved = w.threads.map((t) => (t.threadId === w.threads[1]?.threadId ? { ...t, openTool: { name: 'Bash', since: iso('2026-11-05T11:58:00Z') } } : t))
    await w.threadStore.replace('beta', { bootId: 'b1', lastSeq: 2, stale: false, threads: moved })
    const second = await all(service)
    expect(service.lastBuild().built).toBe(1)
    expect(second.find((r) => r.key === `story:${REPO}#20`)?.threadNote).toBe('in Bash for 2m')
    expect(second).toEqual(await all(w.app()))
  })

  it('builds the rows a queue change moves, and serves what a fresh hub serves', async () => {
    const queue = { keys: [`story:${REPO}#5`] }
    const w = await world(queue)
    const service = w.app()
    const first = await all(service)
    queue.keys = [`story:${REPO}#5`, `story:${REPO}#6`]
    const second = await all(service)
    expect(service.lastBuild().built).toBeGreaterThanOrEqual(1)
    expect(service.lastBuild().built).toBeLessThan(first.length / 2)
    expect(second.find((r) => r.key === `story:${REPO}#6`)?.presentation.label).toMatch(/^Queued/)
    expect(second).toEqual(await all(w.app()))
  })
})
