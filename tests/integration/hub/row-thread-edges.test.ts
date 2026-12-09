// docketship#2273: the thread-verb behaviours beyond row-thread-verbs.test.ts: reply to an ended thread and the agent's failure or silence,
// stop on the newest non-queued run and on a thread with no run or no run id, what stop does to its record when the interrupt times out or is rejected, and resume on a step James marked done.
// The agent is a raw WebSocket client over the real agent link; no test spawns `gh` or reaches T3.
import type { Server } from 'node:http'
import type { ThreadSchema } from '@docketship/contracts'
import { WebSocket } from 'ws'
import type { z } from 'zod'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import type { AutomationRecord } from '../../../src/core/model.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const NOW = new Date('2026-11-05T12:00:00.000Z')
const iso = (text: string): string => new Date(text).toISOString()
const b64 = (text: string): string => Buffer.from(text).toString('base64url')
const keyOf = (story: number): string => `story:${REPO}#${story}`
const rowPath = (story: number, verb: string): string => `/api/rows/${encodeURIComponent(keyOf(story))}:${verb}`

const issue = (number: number): MirrorIssue => ({
  number, title: `Story ${number}`, state: 'open', stateReason: null, body: `## Done when\n- [ ] it works (${number})\n`, url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z', createdAt: '2026-11-01T08:00:00Z', labels: [{ name: 'story', color: '0e8a16' }], comments: [],
})
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }

type AgentThread = z.infer<typeof ThreadSchema>
type Run = AgentThread['runs'][number]
const run = (ordinal: number, status: Run['status'], runId: string | null): Run => ({ status, ordinal, requestedAt: iso('2026-11-05T11:00:30Z'), runId })
const ASSISTANT = (text: string) => ({ id: 'm2', role: 'assistant' as const, createdAt: iso('2026-11-05T11:50:00Z'), text, streaming: false, createdBy: null })
const threadOf = (story: number, runs: Run[], extra: Partial<AgentThread> = {}): AgentThread => ({
  threadId: `dk.${b64(keyOf(story))}.0001`, title: `Work story ${story}`, projectId: 'p1',
  createdAt: iso('2026-11-05T11:00:00Z'), updatedAt: iso('2026-11-05T11:55:00Z'), settledAt: null, archivedAt: null, deletedAt: null,
  branch: `story/${story}-x`, worktreePath: '/tmp/wt', parentThreadId: null, runs,
  messages: [ASSISTANT('GOAL: build it'), { id: 'm1', role: 'user', createdAt: iso('2026-11-05T11:00:10Z'), text: `Work story ${story}`, streaming: false, createdBy: null }],
  openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null, ...extra,
})

const ENDED = threadOf(10, [run(1, 'completed', 'run-1')])
const THREE_RUNS = threadOf(11, [run(1, 'completed', 'run-1'), run(2, 'running', 'run-2'), run(3, 'queued', 'run-3')])
const NO_RUNS = threadOf(12, [])
const NO_RUN_ID = threadOf(13, [run(1, 'running', null)])
const WAITING_DONE = threadOf(14, [run(1, 'completed', 'run-1')], { messages: [ASSISTANT('WAITING ON JAMES: Done')] })
const THREADS = [ENDED, THREE_RUNS, NO_RUNS, NO_RUN_ID, WAITING_DONE]

const servers: Server[] = []
const sockets: WebSocket[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

/** What the agent does with a command: answer ok, never answer, or answer with an error. */
type Behaviour = 'ok' | 'silent' | { error: { code: string; message: string } }
interface Sent { kind: string; threadId: string; text?: string }
interface Rig { base: string; inbox: Sent[]; records: AutomationRecord[]; marks: Array<{ id: string; status: string }> }

async function startHub(options: { timeoutMs?: number; agent?: (message: Sent) => Behaviour } = {}): Promise<Rig> {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  const issues = [10, 11, 12, 13, 14].map(issue)
  await mirror.saveIssues(REPO, issues, issues.map((i) => i.number), [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, META)
  const github = createHubGithub({ store: state, repos: [REPO] })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: options.timeoutMs ?? 2000, log: () => undefined, newId: (() => { let n = 0; return () => `req-${++n}` })() })
  const records: AutomationRecord[] = []
  const marks: Array<{ id: string; status: string }> = []
  const app = createHubApp({
    token: TOKEN, version: '1', github, link, allowCommands: true, rows: { now: () => NOW, viewer: () => ({ login: 'example-owner', role: 'maintainer' }) },
    automation: { record: async (_id, record) => { records.push(record) }, mark: async (id, status) => { marks.push({ id, status }) } },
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
    if (typeof message.requestId !== 'string') return
    const behaviour = options.agent?.(message) ?? 'ok'
    if (behaviour === 'silent') return
    if (behaviour === 'ok') return void socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: {} }))
    socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: false, error: behaviour.error }))
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: 'env-1', bootId: 'b', lastSeq: 0 }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: THREADS }))
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const page = (await (await fetch(`${base}/api/threads`, { headers: auth })).json()) as { total: number }
    if (page.total === THREADS.length) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return { base, inbox, records, marks }
}

const post = (rig: Rig, path: string, body: unknown = {}): Promise<Response> => fetch(`${rig.base}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body) })
const commandsOf = (rig: Rig): Sent[] => rig.inbox.filter((m) => ['message', 'interrupt'].includes(m.kind))
const messageOf = async (res: Response): Promise<string> => ((await res.json()) as { message?: string }).message ?? ''

describe('reply', () => {
  it('sends the text to the thread of an ended row', async () => {
    const rig = await startHub()
    const res = await post(rig, rowPath(10, 'reply'), { text: 'continue' })
    expect(res.status).toBe(200)
    expect(commandsOf(rig)).toMatchObject([{ kind: 'message', threadId: ENDED.threadId, text: 'continue' }])
  })

  it('answers 503 with the agent\'s error text when the agent reports T3 unreachable', async () => {
    const rig = await startHub({ agent: () => ({ error: { code: 't3-unreachable', message: 'T3 unreachable at http://127.0.0.1:1' } }) })
    const res = await post(rig, rowPath(10, 'reply'), { text: 'hello' })
    expect(res.status).toBe(503)
    expect(await messageOf(res)).toContain('T3 unreachable')
  })

  it('answers a timeout error that names the wait when the agent does not answer inside the command timeout', async () => {
    const rig = await startHub({ timeoutMs: 100, agent: () => 'silent' })
    const res = await post(rig, rowPath(10, 'reply'), { text: 'hello' })
    expect(res.status).toBeGreaterThanOrEqual(408)
    expect(await messageOf(res)).toContain('did not reply within 100 ms')
  })
})

describe('stop', () => {
  it('records the stop request against the newest non-queued run and interrupts the thread', async () => {
    const rig = await startHub()
    expect((await post(rig, rowPath(11, 'stop'))).status).toBe(200)
    expect(rig.records).toMatchObject([{ threadId: THREE_RUNS.threadId, rule: 'stop-request', key: 'run-2', value: 'example-owner', status: 'pending' }])
    expect(commandsOf(rig)).toMatchObject([{ kind: 'interrupt', threadId: THREE_RUNS.threadId }])
    expect(rig.marks).toMatchObject([{ status: 'sent' }])
  })

  it('answers 409 naming that the thread has no run to stop, sending no interrupt and writing no record', async () => {
    const rig = await startHub()
    const res = await post(rig, rowPath(12, 'stop'))
    expect(res.status).toBe(409)
    expect(await messageOf(res)).toContain('no run to stop')
    expect(commandsOf(rig)).toEqual([])
    expect(rig.records).toEqual([])
  })

  it('answers 409 naming the missing run id when the stored run has none, sending no interrupt and writing no record', async () => {
    const rig = await startHub()
    const res = await post(rig, rowPath(13, 'stop'))
    expect(res.status).toBe(409)
    expect(await messageOf(res)).toContain('no run id')
    expect(commandsOf(rig)).toEqual([])
    expect(rig.records).toEqual([])
  })

  // docketship#2292: the bridge's rule (row-actions-effects.test.ts 'Stop'): a definite failure of the interrupt drops the stop-request record; an unknown outcome keeps its attribution.
  it('keeps the stop record pending when the agent does not answer the interrupt inside the command timeout, since the run may still have been interrupted', async () => {
    const rig = await startHub({ timeoutMs: 100, agent: (m) => (m.kind === 'interrupt' ? 'silent' : 'ok') })
    const res = await post(rig, rowPath(11, 'stop'))
    expect(res.status).toBeGreaterThanOrEqual(408)
    expect(rig.records).toMatchObject([{ rule: 'stop-request', key: 'run-2', value: 'example-owner', status: 'pending' }])
    expect(rig.marks).toEqual([])
  })

  it('answers the agent\'s error and marks the stop record dropped when the agent rejects the interrupt', async () => {
    const rig = await startHub({ agent: (m) => (m.kind === 'interrupt' ? { error: { code: 'internal', message: 'T3 RPC call failed' } } : 'ok') })
    const res = await post(rig, rowPath(11, 'stop'))
    expect(res.status).toBe(500)
    expect(await messageOf(res)).toContain('T3 RPC call failed')
    expect(rig.records).toMatchObject([{ rule: 'stop-request', key: 'run-2', status: 'pending' }])
    expect(rig.marks).toMatchObject([{ status: 'dropped' }])
  })
})

describe('resume on a step James marked done', () => {
  it('sends the thread a message that says James marked the step done', async () => {
    const rig = await startHub()
    const res = await post(rig, rowPath(14, 'resume'))
    expect(res.status).toBe(200)
    expect(commandsOf(rig)).toMatchObject([{ kind: 'message', threadId: WAITING_DONE.threadId, text: expect.stringMatching(/done/i) as string }])
  })
})
