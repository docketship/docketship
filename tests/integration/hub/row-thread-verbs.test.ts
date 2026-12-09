// #2228: `POST /api/rows/{id}:reply|resume|stop|settle|open` reach the agent that holds the row's current thread over the agent link, behind `allowCommands`.
// The agent is a raw WebSocket client that records every command the hub sends and answers ok; no test spawns `gh` or reaches T3.
import type { Server } from 'node:http'
import type { ThreadSchema } from '@docketship/contracts'
import { WebSocket } from 'ws'
import type { z } from 'zod'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { createAgentLink, createAutomationWriter, createHubApp, createHubGithub, createMemoryThreadStore, writableSets, readSharedLedger, writableAutomationStore } from '../../../packages/hub/src/index.ts'
import { serviceSchemas } from '../../../packages/hub/src/schemas.ts'
import type { AutomationRecord } from '../../../src/core/model.js'
import type { MirrorIssue, MirrorMeta, MirrorPr } from '../../../src/github-mirror/types.js'
import { rebaseHeldText } from '../../../src/core/rebase-text.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { StateStore } from '../../../src/state/state-store.js'
import { createFlaggedCards } from '../../../packages/hub/src/flag-card.ts'
import { createSharedReviewed } from '../../../src/state/shared-reviewed.js'
import type { GitHubPort } from '../../../src/ports/index.js'
import { fakeGitHub } from '../../helpers/fakes/github.js'
import { resumeMessage } from '../../../src/core/work.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const NOW = new Date('2026-11-05T12:00:00.000Z')
const iso = (text: string): string => new Date(text).toISOString()
const b64 = (text: string): string => Buffer.from(text).toString('base64url')

const issue = (number: number, title: string, labels: string[]): MirrorIssue => ({
  number, title, state: 'open', stateReason: null, body: `## Done when\n- [ ] it works (${number})\n`, url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z', createdAt: '2026-11-01T08:00:00Z', labels: labels.map((name) => ({ name, color: '0e8a16' })), comments: [],
})
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }

type AgentThread = z.infer<typeof ThreadSchema>
const RUN_ID = 'run-1'
const threadOf = (story: number, extra: Partial<AgentThread> = {}): AgentThread => ({
  threadId: `dk.${b64(`story:${REPO}#${story}`)}.0001`, title: `Work story ${story}`, projectId: 'p1',
  createdAt: iso('2026-11-05T11:00:00Z'), updatedAt: iso('2026-11-05T11:55:00Z'), settledAt: null, archivedAt: null, deletedAt: null,
  branch: `story/${story}-x`, worktreePath: '/tmp/wt', parentThreadId: null,
  runs: [{ status: 'running', ordinal: 1, requestedAt: iso('2026-11-05T11:00:30Z'), runId: RUN_ID }],
  messages: [
    { id: 'm2', role: 'assistant', createdAt: iso('2026-11-05T11:50:00Z'), text: 'GOAL: build it', streaming: false, createdBy: null },
    { id: 'm1', role: 'user', createdAt: iso('2026-11-05T11:00:10Z'), text: `Work story ${story}`, streaming: false, createdBy: null },
  ],
  openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null, ...extra,
})
const BUSY = threadOf(8)
// Story 9: the run ended and T3 cancelled the question the thread had asked, so the row's ending is `question-cancelled` and Resume is its action.
const QUESTION = 'Which database should the hub use?'
const CANCELLED = threadOf(9, {
  runs: [{ status: 'completed', ordinal: 1, requestedAt: iso('2026-11-05T11:00:30Z'), runId: RUN_ID }],
  messages: [{ id: 'm1', role: 'user', createdAt: iso('2026-11-05T11:00:10Z'), text: 'Work story 9', streaming: false, createdBy: null }],
  cancelledUserInput: { text: QUESTION, askedAt: iso('2026-11-05T11:30:00Z'), cancelledAt: iso('2026-11-05T11:40:00Z') },
})
// Story 10 (#2713): the run is live and the thread holds an open question; T3 queues a message or an interrupt behind it, so the hub dismisses the question first.
const ASKING = threadOf(10, { openUserInput: { text: QUESTION, askedAt: iso('2026-11-05T11:30:00Z') } })
// PR 12: the thread opened the PR, asked about its merge hold and ended. The PR conflicts with develop, so the row offers Resolve conflict.
const PR = 12
const PR_KEY = `pr:${REPO}#${PR}`
const PR_THREAD = threadOf(8, {
  threadId: `dk.${b64(PR_KEY)}.0001`, title: 'Fix the conflict', branch: 'story/8-x',
  runs: [{ status: 'completed', ordinal: 1, requestedAt: iso('2026-11-05T11:00:30Z'), runId: RUN_ID }],
  messages: [
    { id: 'pm2', role: 'assistant', createdAt: iso('2026-11-05T11:50:00Z'), text: `Opened PR #${PR}.\nWAITING ON JAMES: merge hold: touches infra/** (once CI is green)`, streaming: false, createdBy: null },
    { id: 'pm1', role: 'user', createdAt: iso('2026-11-05T11:00:10Z'), text: 'Work story 8', streaming: false, createdBy: null },
  ],
})
const PR_RECORD: MirrorPr = {
  number: PR, title: 'feat: five', state: 'open', draft: false, headSha: 'a'.repeat(40), headRef: 'story/8-x', baseRef: 'develop',
  updatedAt: iso('2026-11-05T11:55:00Z'), labels: [], checks: 'success',
  ext: { url: `https://github.com/${REPO}/pull/${PR}`, mergeable: 'CONFLICTING', closingIssues: [8], body: 'Closes #8', reviewDecision: null, files: [], filesTruncated: false },
}
const keyOf = (story: number): string => `story:${REPO}#${story}`
const rowPath = (story: number, verb: string): string => `/api/rows/${encodeURIComponent(keyOf(story))}:${verb}`

const servers: Server[] = []
const sockets: WebSocket[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

interface Sent { kind: string; threadId: string; text?: string; modelSelection?: unknown }
interface Rig {
  base: string
  /** Every command the hub sent the agent, in order. */
  inbox: Sent[]
  /** Events in the order they happened across the automation port and the agent: `record:<rule>` then `interrupt`. */
  order: string[]
  records: AutomationRecord[]
  disconnect(): void
  /** Answers the interrupts the agent held (see `holdInterrupts`). */
  release(): void
}
interface RigOptions { gh?: GitHubPort; comments9?: string[]; holdInterrupts?: boolean; store?: StateStore; allowCommands?: boolean; connect?: boolean; threads?: AgentThread[]; followUp?: { instanceId: string; model: string }; sent?: () => void; failMessages?: boolean; refusePickedModel?: boolean; commandKinds?: string[] }

const startHub = async (options: RigOptions = {}): Promise<Rig> => {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  const issues = [issue(7, 'No thread yet', ['story', 'approved']), issue(8, 'Busy story', ['story']), { ...issue(9, 'Cancelled question', ['story']), comments: (options.comments9 ?? []).map((body, i) => ({ id: i + 1, body })) }, issue(10, 'Asking story', ['story'])]
  await mirror.saveIssues(REPO, issues, issues.map((i) => i.number), [])
  await mirror.savePrs(REPO, [PR_RECORD], [PR], [])
  await mirror.saveMeta(REPO, META)
  const github = createHubGithub({ store: state, repos: [REPO] })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 2000, log: () => undefined, newId: (() => { let n = 0; return () => `req-${++n}` })() })
  const order: string[] = []
  const records: AutomationRecord[] = []
  const app = createHubApp({
    token: TOKEN, version: '1', github, link, allowCommands: options.allowCommands ?? true, ...(options.gh === undefined ? {} : { githubWrites: { gh: options.gh, reviewed: createSharedReviewed({ store: writableSets(state, ['reviewed'], ['ledger:changes']), now: () => NOW }), flagged: createFlaggedCards(writableSets(state, ['flagged'])) } }), rows: { now: () => NOW, viewer: () => ({ login: 'example-owner', role: 'maintainer' }) },
    automation: options.store === undefined
      ? { record: async (_id, record) => { order.push(`record:${record.rule}`); records.push(record) }, mark: async () => undefined }
      : createAutomationWriter(writableAutomationStore(options.store)),
    ...(options.followUp === undefined ? {} : { followUpModel: async () => ({ modelSelection: options.followUp as { instanceId: string; model: string }, sent: options.sent ?? (() => undefined) }) }),
  })
  const { server, port, base } = await listenHub(app)
  servers.push(server)
  const inbox: Sent[] = []
  let socket: WebSocket | undefined
  const held: string[] = []
  if (options.connect !== false) {
    socket = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    sockets.push(socket)
    await new Promise((resolve) => socket?.once('open', resolve))
    socket.on('message', (data) => {
      const message = JSON.parse(String(data)) as Sent & { requestId?: string }
      inbox.push(message)
      if (message.kind === 'interrupt') order.push('interrupt')
      if (options.holdInterrupts === true && message.kind === 'interrupt' && typeof message.requestId === 'string') { held.push(message.requestId); return }
      if (options.refusePickedModel === true && message.kind === 'message' && message.modelSelection !== undefined && typeof message.requestId === 'string') { socket?.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: false, error: { code: 'internal', message: 'T3 RPC call to http://127.0.0.1:3773 failed: OrchestrationV2DispatchCommandError: Provider instance "claudeAgent_2" is disabled for project b38125a8-948f-441a-96dd-8f757ddaec23.' } })); return }
      if (options.failMessages === true && message.kind === 'message' && typeof message.requestId === 'string') { socket?.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: false, error: { code: 'internal', message: 'T3 down' } })); return }
      if (typeof message.requestId === 'string') socket?.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: {} }))
    })
    socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: 'env-1', bootId: 'b', lastSeq: 0, ...(options.commandKinds === undefined ? {} : { commandKinds: options.commandKinds }) }))
    socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: options.threads ?? [BUSY, CANCELLED] }))
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const page = (await (await fetch(`${base}/api/threads`, { headers: auth })).json()) as { total: number }
      if (page.total === (options.threads ?? [BUSY, CANCELLED]).length) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  return { base, inbox, order, records, disconnect: () => socket?.terminate(), release: () => { for (const requestId of held.splice(0)) socket?.send(JSON.stringify({ v: 1, kind: 'reply', requestId, ok: true, result: {} })) } }
}

const post = (rig: Rig, path: string, body: unknown = {}): Promise<Response> => fetch(`${rig.base}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body) })
const commandsOf = (rig: Rig): Sent[] => rig.inbox.filter((m) => ['message', 'interrupt', 'settle', 'open', 'dismiss-question'].includes(m.kind))

describe('#2228: the thread verbs on rows/{id}', () => {
  it('declares reply, resolve-conflict, resume, stop, settle and open on the rows service', () => {
    for (const verb of ['reply', 'resolve-conflict', 'resume', 'stop', 'settle', 'open']) expect(Object.keys(serviceSchemas.rows), verb).toContain(verb)
  })

  it('resolve-conflict sends a conflicting PR\'s thread the held rebase instruction and returns the row', async () => {
    const rig = await startHub({ threads: [BUSY, CANCELLED, PR_THREAD] })
    const res = await post(rig, `/api/rows/${encodeURIComponent(PR_KEY)}:resolve-conflict`)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: PR_KEY })
    expect(commandsOf(rig)).toMatchObject([{ kind: 'message', threadId: PR_THREAD.threadId, text: rebaseHeldText('develop') }])
  })

  it('reply sends the text to the row\'s thread as a message and returns the row', async () => {
    const rig = await startHub()
    const res = await post(rig, rowPath(8, 'reply'), { text: 'please add a test' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: keyOf(8) })
    expect(commandsOf(rig)).toEqual([{ v: 1, kind: 'message', requestId: 'req-1', threadId: BUSY.threadId, text: 'please add a test' }])
  })

  it('reply refuses an owner-step word when the row offers that verb, and sends nothing', async () => {
    const rig = await startHub({ threads: [CANCELLED] })
    const res = await post(rig, rowPath(9, 'reply'), { text: 'Resume' })
    expect(res.status).toBe(400)
    expect(JSON.stringify(await res.json())).toContain('Press resume')
    expect(commandsOf(rig)).toEqual([])
  })

  it('reply sends an owner-step word the row does not offer', async () => {
    const rig = await startHub()
    expect((await post(rig, rowPath(8, 'reply'), { text: 'Ready' })).status).toBe(200)
    expect(commandsOf(rig)).toHaveLength(1)
  })

  it('reply refuses a body with no text with 400', async () => {
    const rig = await startHub()
    expect((await post(rig, rowPath(8, 'reply'), {})).status).toBe(400)
    expect(commandsOf(rig)).toEqual([])
  })

  it('reply and resume carry the follow-up model in the message command when the hub picks one', async () => {
    const pick = { instanceId: 'codex', model: 'gpt-5' }
    const rig = await startHub({ followUp: pick })
    expect((await post(rig, rowPath(8, 'reply'), { text: 'go on' })).status).toBe(200)
    expect((await post(rig, rowPath(9, 'resume'))).status).toBe(200)
    expect(commandsOf(rig).map((m) => m.modelSelection)).toEqual([pick, pick])
  })

  it('reply records the follow-up pick as sent only after the agent accepts the message (#2472)', async () => {
    const sent = vi.fn()
    const rig = await startHub({ followUp: { instanceId: 'codex', model: 'gpt-5' }, sent })
    expect((await post(rig, rowPath(8, 'reply'), { text: 'go on' })).status).toBe(200)
    expect(sent).toHaveBeenCalledTimes(1)
  })

  it('reply leaves the follow-up pick unrecorded when the agent fails the dispatch (#2472)', async () => {
    const sent = vi.fn()
    const rig = await startHub({ followUp: { instanceId: 'codex', model: 'gpt-5' }, sent, failMessages: true })
    expect((await post(rig, rowPath(8, 'reply'), { text: 'go on' })).status).toBeGreaterThanOrEqual(500)
    expect(commandsOf(rig).map((m) => m.kind)).toEqual(['message'])
    expect(sent).not.toHaveBeenCalled()
  })

  it('reply sends again on the thread\'s own model when T3 has the picked provider disabled for the project (owner, 2026-11-15)', async () => {
    const sent = vi.fn()
    const rig = await startHub({ followUp: { instanceId: 'claudeAgent_2', model: 'claude-sonnet-5-5' }, sent, refusePickedModel: true })
    expect((await post(rig, rowPath(8, 'reply'), { text: 'Ready to mark reviewed' })).status).toBe(200)
    const messages = commandsOf(rig).filter((m) => m.kind === 'message')
    expect(messages.map((m) => m.modelSelection)).toEqual([{ instanceId: 'claudeAgent_2', model: 'claude-sonnet-5-5' }, undefined])
    expect(messages[1]?.text).toBe('Ready to mark reviewed')
    expect(sent).not.toHaveBeenCalled()
  })

  it('reply refuses a whitespace-only text with 400 and sends no message (#2472)', async () => {
    const rig = await startHub()
    expect((await post(rig, rowPath(8, 'reply'), { text: '   ' })).status).toBe(400)
    expect(commandsOf(rig)).toEqual([])
  })

  it('reply leaves modelSelection off the message when the hub picks none', async () => {
    const rig = await startHub()
    await post(rig, rowPath(8, 'reply'), { text: 'go on' })
    expect(commandsOf(rig)[0]).not.toHaveProperty('modelSelection')
  })

  it('resume sends the cancelled question back as the bridge words it, and returns the row', async () => {
    const rig = await startHub()
    const res = await post(rig, rowPath(9, 'resume'))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: keyOf(9) })
    expect(commandsOf(rig)).toMatchObject([{ kind: 'message', threadId: CANCELLED.threadId, text: resumeMessage(QUESTION) }])
  })

  it('resume on a row with no cancelled question is a 409', async () => {
    const rig = await startHub()
    const res = await post(rig, rowPath(8, 'resume'))
    expect(res.status).toBe(409)
    expect(commandsOf(rig)).toEqual([])
  })

  it('stop records a stop-request for the active run, then interrupts the thread', async () => {
    const rig = await startHub()
    const res = await post(rig, rowPath(8, 'stop'))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: keyOf(8) })
    expect(rig.records).toMatchObject([{ threadId: BUSY.threadId, rule: 'stop-request', key: RUN_ID, value: 'example-owner', status: 'pending' }])
    expect(rig.order).toEqual(['record:stop-request', 'interrupt'])
    expect(commandsOf(rig)).toMatchObject([{ kind: 'interrupt', threadId: BUSY.threadId }])
  })

  it('does not hold the repo lock across the agent send: a resume on another story of the repo answers while a stop waits for the agent (#2274 review)', async () => {
    const rig = await startHub({ holdInterrupts: true })
    const stop = post(rig, rowPath(8, 'stop'))
    await vi.waitFor(() => expect(rig.inbox.some((m) => m.kind === 'interrupt')).toBe(true))
    const resumed = await Promise.race([post(rig, rowPath(9, 'resume')).then((res) => res.status), new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), 1500))])
    expect(resumed).toBe(200)
    rig.release()
    expect((await stop).status).toBe(200)
  })

  it('settle settles the row\'s thread and returns the row', async () => {
    const rig = await startHub()
    const res = await post(rig, rowPath(8, 'settle'))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: keyOf(8) })
    expect(commandsOf(rig)).toMatchObject([{ kind: 'settle', threadId: BUSY.threadId }])
  })

  it('settle writes a settle-row record that a bridge ledger read of the same store contains', async () => {
    const store = createMemoryStateStore()
    const rig = await startHub({ store })
    expect((await post(rig, rowPath(8, 'settle'))).status).toBe(200)
    const shared = await readSharedLedger(store, () => undefined)
    expect(shared.automation.map(([, record]) => record)).toMatchObject([{ threadId: BUSY.threadId, rule: 'settle-row', key: null, value: null, status: 'sent' }])
    expect(shared.automation[0]?.[0]).toBe(shared.automation[0]?.[1].commandId)
  })

  it('open brings the row\'s thread up on its machine and returns the row', async () => {
    const rig = await startHub()
    const res = await post(rig, rowPath(8, 'open'))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: keyOf(8) })
    expect(commandsOf(rig)).toMatchObject([{ kind: 'open', threadId: BUSY.threadId }])
  })

  it.each([
    ['reply', { text: 'hi' }],
    ['resume', {}],
    ['stop', {}],
    ['settle', {}],
    ['open', {}],
  ])('%s answers 403 when allowCommands is off, and sends nothing', async (verb, body) => {
    const rig = await startHub({ allowCommands: false })
    const res = await post(rig, rowPath(8, verb), body)
    expect(res.status).toBe(403)
    expect(commandsOf(rig)).toEqual([])
    expect(rig.records).toEqual([])
  })

  it.each([
    ['reply', { text: 'hi' }],
    ['resume', {}],
    ['stop', {}],
    ['settle', {}],
    ['open', {}],
  ])('%s on a row with no thread is a 409 Conflict that names the row', async (verb, body) => {
    const rig = await startHub()
    const res = await post(rig, rowPath(7, verb), body)
    expect(res.status).toBe(409)
    expect(((await res.json()) as { message: string }).message).toContain(keyOf(7))
    expect(commandsOf(rig)).toEqual([])
    expect(rig.records).toEqual([])
  })

  it('an unknown row is a 404 and a malformed id is a 400', async () => {
    const rig = await startHub()
    expect((await post(rig, rowPath(99, 'settle'))).status).toBe(404)
    expect((await post(rig, '/api/rows/not-a-key:settle')).status).toBe(400)
  })

  it('stop on a row whose thread holds a pending question dismisses the question, then interrupts the run, and returns ok (#2713)', async () => {
    const rig = await startHub({ threads: [BUSY, CANCELLED, ASKING], commandKinds: ['dismiss-question', 'interrupt'] })
    const res = await post(rig, rowPath(10, 'stop'))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: keyOf(10) })
    expect(commandsOf(rig)).toMatchObject([{ kind: 'dismiss-question', threadId: ASKING.threadId }, { kind: 'interrupt', threadId: ASKING.threadId }])
    expect(commandsOf(rig).find((m) => m.kind === 'dismiss-question')).not.toHaveProperty('text')
  })

  it('stop on a thread with no pending question sends no dismiss-question (#2713)', async () => {
    const rig = await startHub({ commandKinds: ['dismiss-question', 'interrupt'] })
    expect((await post(rig, rowPath(8, 'stop'))).status).toBe(200)
    expect(commandsOf(rig).map((m) => m.kind)).toEqual(['interrupt'])
  })

  it('stop on a pending question still interrupts when the agent predates dismiss-question (#2713)', async () => {
    const rig = await startHub({ threads: [BUSY, CANCELLED, ASKING] })
    expect((await post(rig, rowPath(10, 'stop'))).status).toBe(200)
    expect(commandsOf(rig).map((m) => m.kind)).toEqual(['interrupt'])
  })

  it('dismiss on a row whose thread holds a pending question dismisses the question, then settles the thread (#2713)', async () => {
    const rig = await startHub({ threads: [BUSY, CANCELLED, ASKING], commandKinds: ['dismiss-question', 'settle'] })
    const res = await post(rig, rowPath(10, 'dismiss'))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: keyOf(10) })
    expect(commandsOf(rig)).toMatchObject([{ kind: 'dismiss-question', threadId: ASKING.threadId }, { kind: 'settle', threadId: ASKING.threadId }])
    expect(rig.records).toMatchObject([{ threadId: ASKING.threadId, rule: 'settle-row', status: 'sent' }])
  })

  it('with no agent connected the row holds no thread, and stop answers 409 and writes no record', async () => {
    const rig = await startHub({ connect: false })
    const res = await post(rig, rowPath(8, 'stop'))
    expect(res.status).toBe(409)
    expect(((await res.json()) as { message: string }).message.length).toBeGreaterThan(0)
    expect(rig.records).toEqual([])
  })
})

// docketship#4415: the Run box's message is the one sign that the owner ran an after-merge step, so the hub marks the story for the post-merge run.
describe('docketship#4415: a Run box press marks the story', () => {
  const step = (when: object): string => `<!-- docketship:run ${JSON.stringify({ when, where: { machine: 'beta', repo: REPO, ref: 'develop', dir: '.' }, command: 'pulumi up --stack dev', changes: 'one alarm' })} -->`
  const AFTER_MERGE = step({ kind: 'after-merge', pr: 50, base: 'develop' })
  const boxText = 'Ran `pulumi up --stack dev` at develop on beta:\n\nsecret-looking-output 123'
  const press = async (comment: string, text: string): Promise<{ writes: string[][]; sent: Sent[] }> => {
    const writes: string[][] = []
    const gh = fakeGitHub({ run: (args) => { if (args[0] === 'issue' && args[1] === 'comment') writes.push([...args]); return '' } })
    const rig = await startHub({ gh, comments9: [comment] })
    expect((await post(rig, rowPath(9, 'reply'), { text })).status).toBe(200)
    return { writes, sent: commandsOf(rig).filter((m) => m.kind === 'message') }
  }

  it('posts one run-output comment that holds none of the output, and still sends the output to the thread', async () => {
    const { writes, sent } = await press(AFTER_MERGE, boxText)
    expect(writes).toHaveLength(1)
    expect(writes[0]?.slice(0, 6)).toEqual(['issue', 'comment', '9', '--repo', REPO, '--body'])
    expect(writes[0]?.[6]).toMatch(/^<!-- docketship:run-output -->\n/)
    expect(writes[0]?.[6]).not.toContain('secret-looking-output')
    expect(sent.map((m) => m.text)).toEqual([boxText])
  })

  it.each([
    ['a plain reply', AFTER_MERGE, 'I will run it tonight'],
    ['a Run box press for a step that runs now', step({ kind: 'now', sha: 'abcdef1' }), boxText],
    ['a Run box press with no output', AFTER_MERGE, 'Ran `pulumi up --stack dev` at develop on beta:\n\n'],
  ])('posts no comment for %s', async (_what, comment, text) => {
    expect((await press(comment, text)).writes).toEqual([])
  })
})
