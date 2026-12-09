// docketship#4104: `POST /api/rows/{id}:comment-line` sends one comment on one diff line of a PR row to the thread bound to that PR.
// The message holds `path:line`, at most 5 lines of the file's diff hunk (read once from GitHub through the hub's `gh`), and the text. It posts nothing to GitHub.
// No test reaches GitHub or T3: a fake `gh` answers the one pulls/files read, and the agent is a raw WebSocket client that records every command.
import type { Server } from 'node:http'
import type { ThreadSchema } from '@docketship/contracts'
import { WebSocket } from 'ws'
import type { z } from 'zod'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore, writableSets } from '../../../packages/hub/src/index.ts'
import { serviceSchemas } from '../../../packages/hub/src/schemas.ts'
import type { MirrorPr } from '../../../src/github-mirror/types.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createSharedReviewed } from '../../../src/state/shared-reviewed.js'
import type { GitHubPort } from '../../../src/ports/types.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const NOW = new Date('2026-11-25T12:00:00.000Z')
const iso = (text: string): string => new Date(text).toISOString()
const b64 = (text: string): string => Buffer.from(text).toString('base64url')

const pr = (number: number): MirrorPr => ({ number, title: `feat: pr ${number}`, state: 'open', draft: false, baseRef: 'develop', headRef: `story/${number}-x`, headSha: 'a'.repeat(40), updatedAt: '2026-11-24T09:00:00Z', labels: [], checks: 'success' } as unknown as MirrorPr)
const BOUND = 40
const UNBOUND = 41
const keyOf = (number: number): string => `pr:${REPO}#${number}`
const rowPath = (number: number): string => `/api/rows/${encodeURIComponent(keyOf(number))}:comment-line`

const threadOf = (number: number): z.infer<typeof ThreadSchema> => ({
  threadId: `dk.${b64(keyOf(number))}.0001`, title: `Work pr ${number}`, projectId: 'p1',
  createdAt: iso('2026-11-25T11:00:00Z'), updatedAt: iso('2026-11-25T11:55:00Z'), settledAt: null, archivedAt: null, deletedAt: null,
  branch: `story/${number}-x`, worktreePath: '/tmp/wt', parentThreadId: null,
  runs: [{ status: 'running', ordinal: 1, requestedAt: iso('2026-11-25T11:00:30Z'), runId: 'run-1' }],
  messages: [{ id: 'm1', role: 'user', createdAt: iso('2026-11-25T11:00:10Z'), text: `Work pr ${number}`, streaming: false, createdBy: null }],
  openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null,
})

// New-file lines 38 to 47; line 42 is the added `const renameMe = 1`. Lines 38 to 41 are context, 43 on are context or additions.
const PATCH = [
  '@@ -38,8 +38,10 @@ export function f() {',
  ' const a = 1',
  ' const b = 2',
  ' const c = 3',
  ' const d = 4',
  '+const renameMe = 1',
  '+const next = 2',
  ' const e = 5',
  ' const g = 6',
  ' const h = 7',
  ' const i = 8',
].join('\n')

const servers: Server[] = []
const sockets: WebSocket[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

interface Sent { kind: string; threadId: string; text?: string }
interface Rig { base: string; inbox: Sent[]; ghCalls: string[][] }
interface RigOptions { ghFails?: boolean; /** Replaces the PR's files answer: page N of the read is `filesPages[N - 1]`, and a page past the end is empty. */ filesPages?: unknown[][] }

const startHub = async (options: RigOptions = {}): Promise<Rig> => {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  await mirror.saveIssues(REPO, [], [], [])
  await mirror.savePrs(REPO, [pr(BOUND), pr(UNBOUND)], [BOUND, UNBOUND], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  const github = createHubGithub({ store: state, repos: [REPO] })
  const ghCalls: string[][] = []
  const gh: Pick<GitHubPort, 'run'> = {
    run: async (args) => {
      ghCalls.push([...args])
      if (options.ghFails === true) throw new Error('gh: HTTP 502')
      if (options.filesPages !== undefined && args[0] === 'api' && String(args[1]).startsWith(`repos/${REPO}/pulls/${BOUND}/files`)) {
        const page = Number(/[?&]page=(\d+)/.exec(String(args[1]))?.[1] ?? '1')
        return { stdout: JSON.stringify(options.filesPages[page - 1] ?? []), stderr: '' }
      }
      if (args[0] === 'api' && String(args[1]).startsWith(`repos/${REPO}/pulls/${BOUND}/files`)) return { stdout: JSON.stringify([{ filename: 'b.ts', patch: '@@ -1 +1 @@\n-x\n+y' }, { filename: 'a.ts', patch: PATCH }]), stderr: '' }
      return { stdout: '[]', stderr: '' }
    },
  }
  const reviewed = createSharedReviewed({ store: writableSets(state, ['reviewed'], ['ledger:changes']), now: () => NOW })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 2000, log: () => undefined, newId: (() => { let n = 0; return () => `req-${++n}` })() })
  const app = createHubApp({
    token: TOKEN, version: '1', github, link, allowCommands: true,
    rows: { now: () => NOW, viewer: () => ({ login: 'example-owner', role: 'maintainer' }) },
    githubWrites: { gh, reviewed },
  })
  const { server, port, base } = await listenHub(app)
  servers.push(server)
  const inbox: Sent[] = []
  const socket = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as Sent & { requestId?: string }
    inbox.push(message)
    if (typeof message.requestId === 'string') socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: {} }))
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: 'env-1', bootId: 'b', lastSeq: 0 }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [threadOf(BOUND)] }))
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const page = (await (await fetch(`${base}/api/threads`, { headers: auth })).json()) as { total: number }
    if (page.total === 1) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return { base, inbox, ghCalls }
}

const post = (rig: Rig, number: number, body: unknown): Promise<Response> => fetch(`${rig.base}${rowPath(number)}`, { method: 'POST', headers: auth, body: JSON.stringify(body) })
const messagesOf = (rig: Rig): Sent[] => rig.inbox.filter((m) => m.kind === 'message')
const LINE = { path: 'a.ts', line: 42, side: 'RIGHT', text: 'rename this' }

describe('docketship#4104: rows/{id}:comment-line', () => {
  it('is declared on the rows service', () => {
    expect(Object.keys(serviceSchemas.rows)).toContain('comment-line')
  })

  it('sends one message to the bound thread that starts with a.ts:42 and ends with the text', async () => {
    const rig = await startHub()
    const res = await post(rig, BOUND, LINE)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: keyOf(BOUND) })
    const sent = messagesOf(rig)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.threadId).toBe(threadOf(BOUND).threadId)
    expect(sent[0]?.text?.startsWith('a.ts:42')).toBe(true)
    expect(sent[0]?.text?.endsWith('rename this')).toBe(true)
  })

  it('puts at most 5 lines of the commented file\'s hunk in the message, ending at the commented line', async () => {
    const rig = await startHub()
    expect((await post(rig, BOUND, LINE)).status).toBe(200)
    const text = messagesOf(rig)[0]?.text ?? ''
    const hunk = text.split('\n').filter((l) => /^[ +-]/.test(l) && !l.startsWith('-- '))
    expect(hunk.length).toBeGreaterThan(0)
    expect(hunk.length).toBeLessThanOrEqual(5)
    expect(hunk.at(-1)).toBe('+const renameMe = 1')
    expect(text).not.toContain('const next = 2')
    expect(text).not.toContain('-x')
  })

  it('reads the pull request\'s files once through gh and posts nothing to GitHub', async () => {
    const rig = await startHub()
    expect((await post(rig, BOUND, LINE)).status).toBe(200)
    const reads = rig.ghCalls.filter((c) => String(c[1] ?? '').includes('/files'))
    expect(reads).toHaveLength(1)
    expect(rig.ghCalls.filter((c) => c.includes('POST') || c.includes('-X') || c[0] === 'pr')).toEqual([])
  })

  it('sends the comment with no hunk when GitHub cannot be read', async () => {
    const rig = await startHub({ ghFails: true })
    expect((await post(rig, BOUND, LINE)).status).toBe(200)
    expect(messagesOf(rig)[0]?.text).toBe('a.ts:42 (RIGHT)\n\nrename this')
  })

  it('keeps the hunk of a file that is not among the first 100 changed files', async () => {
    const filler = Array.from({ length: 100 }, (_, i) => ({ filename: `src/filler-${i}.ts`, patch: '@@ -1 +1 @@\n-x\n+y' }))
    const rig = await startHub({ filesPages: [filler, [{ filename: 'deep/late.ts', patch: PATCH }]] })
    expect((await post(rig, BOUND, { ...LINE, path: 'deep/late.ts' })).status).toBe(200)
    const text = messagesOf(rig)[0]?.text ?? ''
    expect(text.startsWith('deep/late.ts:42')).toBe(true)
    expect(text).toContain('+const renameMe = 1')
  })

  it('stops reading pages once the commented file is found', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ filename: i === 3 ? 'a.ts' : `src/f-${i}.ts`, patch: i === 3 ? PATCH : undefined }))
    const rig = await startHub({ filesPages: [full, [{ filename: 'z.ts' }]] })
    expect((await post(rig, BOUND, LINE)).status).toBe(200)
    expect(rig.ghCalls.filter((c) => String(c[1] ?? '').includes('/files'))).toHaveLength(1)
  })

  it('answers 409 "no thread on this PR" for a PR row with no bound thread and sends nothing', async () => {
    const rig = await startHub()
    const res = await post(rig, UNBOUND, LINE)
    expect(res.status).toBe(409)
    expect(JSON.stringify(await res.json())).toMatch(/no thread on this PR/i)
    expect(messagesOf(rig)).toEqual([])
  })

  it('answers 400 for a blank text and sends nothing', async () => {
    const rig = await startHub()
    expect((await post(rig, BOUND, { ...LINE, text: '   ' })).status).toBe(400)
    expect((await post(rig, BOUND, { path: 'a.ts', line: 42, side: 'RIGHT' })).status).toBe(400)
    expect(messagesOf(rig)).toEqual([])
  })

  it('answers 400 for a body with no path, a line below 1 or a side other than LEFT and RIGHT', async () => {
    const rig = await startHub()
    for (const body of [{ ...LINE, path: '' }, { ...LINE, line: 0 }, { ...LINE, line: 4.5 }, { ...LINE, side: 'MIDDLE' }]) expect((await post(rig, BOUND, body)).status, JSON.stringify(body)).toBe(400)
    expect(messagesOf(rig)).toEqual([])
  })
})
