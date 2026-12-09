// docketship#2232: `POST /api/rows/{id}:restore` and `:retire` send the agent link's `restore` and `retire` commands to the machine that holds the row's thread, behind
// `allowCommands`. `retire` then dismisses the launch records in the shared launch set (the machine-local part, git, runs on the agent; the shared write runs on the hub).
// The agent is a raw WebSocket client that records every command and answers from a script; no test spawns git, `gh` or reaches T3.
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { ThreadSchema } from '@docketship/contracts'
import type { z } from 'zod'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { StateStore } from '../../../src/state/state-store.js'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { serviceSchemas } from '../../../packages/hub/src/schemas.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const REPO = 'Acme/App'
const AT = '2026-11-06T12:00:00.000Z'
const iso = (text: string): string => new Date(text).toISOString()
const b64 = (text: string): string => Buffer.from(text).toString('base64url')
const keyOf = (story: number): string => `story:${REPO}#${story}`

const issue = (number: number): MirrorIssue => ({
  number, title: `Story ${number}`, state: 'open', stateReason: null, body: `## Done when\n- [ ] it works (${number})\n`, url: `https://github.com/acme/app/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z', createdAt: '2026-11-01T08:00:00Z', labels: [{ name: 'story', color: '0e8a16' }], comments: [],
})
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }

type AgentThread = z.infer<typeof ThreadSchema>
const threadOf = (story: number, extra: Partial<AgentThread> = {}): AgentThread => ({
  threadId: `dk.${b64(keyOf(story))}.0001`, title: `Work story ${story}`, projectId: 'p1', createdAt: iso('2026-11-05T11:00:00Z'), updatedAt: iso('2026-11-05T11:55:00Z'),
  settledAt: null, archivedAt: null, deletedAt: null, branch: `story/${story}-x`, worktreePath: '/tmp/wt-gone', parentThreadId: null,
  runs: [{ status: 'completed', ordinal: 1, requestedAt: iso('2026-11-05T11:00:30Z'), runId: 'run-1' }],
  messages: [{ id: 'm1', role: 'assistant', createdAt: iso('2026-11-05T11:50:00Z'), text: 'I stopped here.', streaming: false, createdBy: null }],
  openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null, ...extra,
})
// Story 7: the thread's worktree folder is gone, so the row's ending is `worktree-missing` (Restore and Retire are its actions). Story 8: an intact worktree.
const GONE = threadOf(7, { missingWorktree: { path: '/tmp/wt-gone', checkedOutAt: null } })
const INTACT = threadOf(8)

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Sent { kind: string; requestId?: string; threadId?: string; candidates?: unknown }
interface Rig { hub: RunningHub; raw: StateStore; inbox: Sent[]; otherInbox: Sent[] }
interface RigOptions { allowCommands?: boolean; reply?: (message: Sent) => { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } }; launches?: Record<string, unknown>; /** Launch records the agent reports from its picker.db (they carry `branch`). */ reported?: Record<string, unknown>[]; /** A second machine, `alpha`, whose agent reports these launches from its own picker.db. */ otherReported?: Record<string, unknown>[] }

async function rig(options: RigOptions = {}): Promise<Rig> {
  const raw = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') })
  await mirror.saveIssues(REPO, [issue(7), issue(8)], [7, 8], [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, META)
  await raw.putRecords('launch', options.launches ?? {})
  const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, allowCommands: options.allowCommands ?? true, now: () => Date.parse(AT), viewer: () => ({ login: 'example-owner', role: 'maintainer' }) })
  cleanups.push(() => hub.stop())
  const inbox: Sent[] = []
  const otherInbox: Sent[] = []
  const socket = new WebSocket(`${hub.url.replace('http', 'ws')}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  cleanups.push(() => socket.terminate())
  await new Promise((resolve) => socket.once('open', resolve))
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as Sent
    inbox.push(message)
    if (message.requestId !== undefined) socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ...(options.reply?.(message) ?? { ok: true, result: {} }) }))
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: 'env-1', bootId: 'b', lastSeq: 0 }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [GONE, INTACT] }))
  if (options.reported !== undefined) socket.send(JSON.stringify({ v: 1, kind: 'registry', registry: [REPO], launches: options.reported, adopted: {}, snoozes: [], automation: [] }))
  if (options.otherReported !== undefined) {
    const other = new WebSocket(`${hub.url.replace('http', 'ws')}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    cleanups.push(() => other.terminate())
    await new Promise((resolve) => other.once('open', resolve))
    other.on('message', (data) => {
      const message = JSON.parse(String(data)) as Sent & { machine?: string }
      otherInbox.push(message)
    })
    other.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'alpha', agentVersion: '0', t3EnvironmentId: 'env-2', bootId: 'b2', lastSeq: 0 }))
    other.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [] }))
    other.send(JSON.stringify({ v: 1, kind: 'registry', registry: [REPO], launches: options.otherReported, adopted: {}, snoozes: [], automation: [] }))
  }
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const page = (await (await fetch(`${hub.url}/api/threads`, { headers: auth })).json()) as { total: number }
    if (page.total === 2) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return { hub, raw, inbox, otherInbox }
}

const verb = (r: Rig, story: number, name: string): Promise<Response> => fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(story))}:${name}`, { method: 'POST', headers: auth, body: '{}' })
const commands = (r: Rig): Sent[] => r.inbox.filter((m) => m.kind === 'restore' || m.kind === 'retire')
const picker = (threadId: string, branch: string | null) => ({ threadId, subjectKey: keyOf(7), kind: 'start', commandId: null, attempts: 1, branch, createdAt: '2026-11-05T10:00:00.000Z', attemptedAt: '2026-11-05T10:00:00.000Z', sentAt: null, step: 'thread', errorCode: null, errorText: null, dismissedAt: null })
const launch = (threadId: string, extra: Record<string, unknown> = {}) => ({ threadId, subjectKey: keyOf(7), kind: 'start', createdAt: '2026-11-05T10:00:00.000Z', attempts: 1, attemptedAt: '2026-11-05T10:00:00.000Z', errorCode: null, errorText: null, dismissedAt: null, owner: 'beta', branch: 'story/7-x', ...extra })

describe('#2232: rows/{id}:restore', () => {
  it('declares restore and retire on the rows service', () => {
    for (const name of ['restore', 'retire']) expect(Object.keys(serviceSchemas.rows), name).toContain(name)
  })

  it('sends restore to the machine holding the thread and returns the row', async () => {
    const r = await rig()
    const res = await verb(r, 7, 'restore')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: keyOf(7) })
    expect(commands(r)).toMatchObject([{ v: 1, kind: 'restore', threadId: GONE.threadId }])
  })

  it('answers 409 and sends nothing for a row whose worktree is intact', async () => {
    const r = await rig()
    expect((await verb(r, 8, 'restore')).status).toBe(409)
    expect(commands(r)).toEqual([])
  })

  it('answers 409 when the agent reports the branch is gone or held elsewhere', async () => {
    const r = await rig({ reply: () => ({ ok: false, error: { code: 'conflict', message: 'branch story/7-x is checked out at /tmp/other' } }) })
    expect((await verb(r, 7, 'restore')).status).toBe(409)
  })
})

describe('#2232: rows/{id}:retire', () => {
  it("sends retire with the subject's open launches, then dismisses the thread's launch and each orphan the agent names", async () => {
    const launches = { [keyOf(7)]: launch(GONE.threadId) }
    const reported = [picker(GONE.threadId, 'story/7-x'), picker('orphan-1', null)]
    const r = await rig({ launches, reported, reply: () => ({ ok: true, result: { dismiss: ['orphan-1'] } }) })
    const res = await verb(r, 7, 'retire')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: keyOf(7) })
    const [sent] = commands(r)
    expect(sent).toMatchObject({ kind: 'retire', threadId: GONE.threadId })
    expect(sent?.candidates).toEqual(expect.arrayContaining([{ threadId: GONE.threadId, branch: 'story/7-x', machineId: 'beta' }, { threadId: 'orphan-1', branch: null, machineId: 'beta' }]))
    const stored = (await r.raw.getRecords('launch', [keyOf(7)]))[keyOf(7)] as { dismissedAt: string | null }
    expect(stored.dismissedAt).not.toBeNull()
    expect((await r.raw.readAfter('ledger:changes', '0')).map((e) => e.entry)).toContainEqual({ set: 'launch', id: keyOf(7) })
  })

  it("sends only the target machine's launches, so a retire on beta never names a launch that alpha holds", async () => {
    const launches = { [keyOf(7)]: launch(GONE.threadId) }
    const reported = [picker(GONE.threadId, 'story/7-x'), picker('orphan-beta', null)]
    const otherReported = [picker('orphan-alpha', null)]
    // The agent names every candidate it is sent, as an agent that knows no thread of them would.
    const r = await rig({ launches, reported, otherReported, reply: (m) => ({ ok: true, result: { dismiss: ((m.candidates as Array<{ threadId: string }> | undefined) ?? []).map((c) => c.threadId) } }) })
    expect((await verb(r, 7, 'retire')).status).toBe(200)
    const [sent] = commands(r)
    const ids = ((sent?.candidates as Array<{ threadId: string; machineId?: string }>) ?? []).map((c) => c.threadId)
    expect(ids).toContain('orphan-beta')
    expect(ids).not.toContain('orphan-alpha')
    expect((sent?.candidates as Array<{ machineId?: string }>).every((c) => c.machineId === 'beta')).toBe(true)
    expect(r.otherInbox.filter((m) => m.kind === 'retire')).toEqual([])
  })

  it('answers 409, sends nothing and writes nothing for a row whose worktree is intact', async () => {
    const r = await rig({ launches: { [keyOf(8)]: launch(INTACT.threadId, { subjectKey: keyOf(8) }) } })
    expect((await verb(r, 8, 'retire')).status).toBe(409)
    expect(commands(r)).toEqual([])
    expect(((await r.raw.getRecords('launch', [keyOf(8)]))[keyOf(8)] as { dismissedAt: string | null }).dismissedAt).toBeNull()
  })

  it('dismisses nothing when the agent fails', async () => {
    const launches = { [keyOf(7)]: launch(GONE.threadId) }
    const r = await rig({ launches, reply: () => ({ ok: false, error: { code: 'internal', message: 'T3 unreachable' } }) })
    expect((await verb(r, 7, 'retire')).status).toBeGreaterThanOrEqual(500)
    expect(((await r.raw.getRecords('launch', [keyOf(7)]))[keyOf(7)] as { dismissedAt: string | null }).dismissedAt).toBeNull()
  })
})

describe('#2232: restore and retire behind allowCommands', () => {
  it('answer 403 and send nothing when the hub is read-only', async () => {
    const r = await rig({ allowCommands: false })
    for (const name of ['restore', 'retire']) expect((await verb(r, 7, name)).status, name).toBe(403)
    expect(commands(r)).toEqual([])
  })
})
