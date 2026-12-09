// docketship#2231: `POST /api/rows/{id}:<launch verb>` sends the agent link's `launch` command to the machine the page picked (`environmentId`), behind `allowCommands`.
// The hub runs the bridge's admission, thread cap, start-queue claim, brief and model pick; the agent is a raw WebSocket client that records each command and answers
// as an agent does (a thread id and the launch record). The store is the bridges' shared store: a bridge reader (`readSharedLedger`, the queue's records) checks what the hub wrote.
// No test spawns `gh` or reaches T3.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import type { ThreadSchema } from '@docketship/contracts'
import type { z } from 'zod'
import type { GitHubPort } from '../../../src/ports/index.js'
import { fakeGitHub } from '../../helpers/fakes/github.js'
import { readSharedLedger, serviceSchemas } from '../../../packages/hub/src/index.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { subjectOf } from '../../../src/core/work.js'
import { START_QUEUE_SET, queueKeysOf } from '../../../src/launch/shared-start-queue.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { StateStore } from '../../../src/state/state-store.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const iso = (text: string): string => new Date(text).toISOString()
const b64 = (text: string): string => Buffer.from(text).toString('base64url')
const keyOf = (story: number): string => `story:${REPO}#${story}`

const LAUNCH_VERBS = ['start', 'start-new', 'start-now', 'retry', 'answer', 'answer-with-text', 'review', 'define', 'repro', 'verify', 'unblock', 'fix', 'thread-on-this'] as const

const issue = (number: number, updatedAt = '2026-11-04T08:00:00Z'): MirrorIssue => ({
  number, title: `Story ${number}`, state: 'open', stateReason: null, body: `## Done when\n- [ ] it works (${number})\n\n## Won't\n- Anything else.\n\n## Related\n- #2: both assume the hub is up. agrees\n`, url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt, createdAt: updatedAt === '2026-11-04T08:00:00Z' ? '2026-11-01T08:00:00Z' : updatedAt, labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }], comments: [],
  // An epic parent, so the story is not held for "no epic" and lists Start.
  parent: { number: 1, state: 'open', labels: ['epic'] },
})
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }

type AgentThread = z.infer<typeof ThreadSchema>
const SONNET = { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5', options: [{ id: 'effort', value: 'high' }] }
const OPUS = { instanceId: 'claudeAgent', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'xhigh' }] }
// The agent link carries a model's options as a record; the page and the bridge's config carry a list of `{ id, value }`.
const OPUS_WIRE = { instanceId: 'claudeAgent', model: 'claude-opus-5-5', options: { effort: 'xhigh' } }
const threadOf = (story: number, projectId: string, extra: Partial<AgentThread> = {}): AgentThread => ({
  threadId: `dk.${b64(keyOf(story))}.0001`, title: `Work story ${story}`, projectId,
  createdAt: iso('2026-11-06T11:58:00Z'), updatedAt: iso('2026-11-06T11:59:30Z'), settledAt: null, archivedAt: null, deletedAt: null,
  branch: `story/${story}-x`, worktreePath: `/tmp/wt-${story}`, parentThreadId: null,
  runs: [{ status: 'running', ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: `run-${story}` }],
  messages: [
    { id: 'm2', role: 'assistant', createdAt: iso('2026-11-06T11:59:00Z'), text: 'GOAL: build it', streaming: false, createdBy: null },
    { id: 'm1', role: 'user', createdAt: iso('2026-11-06T11:58:10Z'), text: `Work story ${story}`, streaming: false, createdBy: null },
  ],
  openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null, ...extra,
})

const hubs: RunningHub[] = []
const sockets: WebSocket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const hub of hubs.splice(0)) await hub.stop()
})

interface Sent { kind: string; requestId?: string; threadId?: string; projectId?: string; brief?: string; text?: string; modelSelection?: { instanceId: string; model: string }; worktree?: { strategy: string; baseBranch?: string; branch?: string; prepare?: { repo: string; id: string; title: string; branchPrefix: string } }; launch?: { subjectKey: string; kind: string } }
type Answer = { threadId: string } | { error: { code: string; message: string } }
interface Machine {
  id: string
  /** Every `launch` the hub sent this agent. */
  launches: Sent[]
  /** Every command of any kind. */
  inbox: Sent[]
  /** How the agent answers the next launch; default: a thread id and a launch record. */
  answer: (command: Sent, n: number) => Answer
  push(threads: AgentThread[]): void
  disconnect(): void
}
interface Rig { hub: RunningHub; raw: StateStore; machines: Record<string, Machine> }

const defaultAnswer = (command: Sent, n: number): Answer => ({ threadId: command.threadId ?? `thr-new-${n}` })

async function connect(hub: RunningHub, id: string, environmentId: string, threads: AgentThread[], hello: { cliPath?: string } = {}): Promise<Machine> {
  const socket = new WebSocket(`${hub.url.replace('http', 'ws')}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  const machine: Machine = { id, launches: [], inbox: [], answer: defaultAnswer, push: () => undefined, disconnect: () => socket.terminate() }
  let seq = 1
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as Sent
    machine.inbox.push(message)
    if (message.requestId === undefined) return
    if (message.kind !== 'launch') return void socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: {} }))
    machine.launches.push(message)
    const answer = machine.answer(message, machine.launches.length)
    if ('error' in answer) return void socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: false, error: answer.error }))
    // The reply carries the launch record the agent holds (the in-flight fields too): the hub writes it to the shared set.
    const record = { threadId: answer.threadId, subjectKey: message.launch?.subjectKey ?? '', kind: message.launch?.kind ?? 'start', commandId: message.requestId, branch: message.worktree?.branch ?? null, createdAt: '2026-11-06T12:00:00.000Z', attemptedAt: '2026-11-06T12:00:00.000Z', sentAt: '2026-11-06T12:00:01.000Z', attempts: 1, step: 'thread', errorCode: null, errorText: null }
    socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: { threadId: answer.threadId, launch: record } }))
  })
  machine.push = (next) => socket.send(JSON.stringify({ v: 1, kind: 'changes', seq: (seq += 1), threads: next, removedThreadIds: [] }))
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: id, agentVersion: '0', t3EnvironmentId: environmentId, bootId: `boot-${id}`, lastSeq: 0, ...hello }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads }))
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const page = (await (await fetch(`${hub.url}/api/threads?$limit=100`, { headers: auth })).json()) as { data?: Array<{ machineId: string }> }
    if ((page.data ?? []).some((t) => t.machineId === id)) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return machine
}

interface RigOptions { /** docketship#4415: comments on story 7, which then also asks the owner (`needs-decision`); and the hub's `gh`. */ comments7?: string[]; gh?: GitHubPort; /** Issues touched a minute before the rig's clock, so a Start brief is the build brief and not the stale reconfirm brief. */ freshIssues?: boolean; allowCommands?: boolean; maxThreads?: number; defaultMachine?: string; /** docketship#3686: the `cli.js` path venus's hello names. */ venusCliPath?: string; modelSelect?: () => Promise<{ modelSelection: typeof SONNET; tier: 'menial' | 'daily' | 'deep'; tierSource: 'rule'; lane: 'claude'; percents: number[]; notes: string[] }> }

async function rig(options: RigOptions = {}): Promise<Rig> {
  const raw = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') })
  const issues = [7, 8, 9, 10].map((n) => issue(n, options.freshIssues === true ? '2026-11-06T11:59:00Z' : undefined))
  if (options.comments7 !== undefined) Object.assign(issues[0]!, { comments: options.comments7.map((body, i) => ({ id: i + 1, body })), labels: [...issues[0]!.labels, { name: 'needs-decision', color: '0e8a16' }] })
  await mirror.saveIssues(REPO, issues, issues.map((i) => i.number), [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, META)
  const hub = await startHubServer({
    ...(options.gh === undefined ? {} : { gh: options.gh }), port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, allowCommands: options.allowCommands ?? true, now: () => Date.parse('2026-11-06T12:00:00.000Z'), rows: { now: () => new Date('2026-11-06T12:00:00.000Z') },
    // The hub's launch settings: the default machine for the page's local environment (no id), and the bridge's config slice the launch path reads.
    launch: {
      defaultMachine: options.defaultMachine ?? 'beta',
      config: {
        default: { modelSelection: SONNET, runtimeMode: 'full-access', interactionMode: 'default', baseBranch: 'develop' },
        projects: {},
        providers: [{ instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet' }, { model: 'claude-opus-5-5', label: 'Opus' }] }, { instanceId: 'claudeAgent_example-org', label: 'Claude (example-org)', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet' }] }],
        maxThreads: options.maxThreads ?? 4,
      },
      ...(options.modelSelect === undefined ? {} : { modelSelect: options.modelSelect }),
    },
  } as Parameters<typeof startHubServer>[0])
  hubs.push(hub)
  // beta (T3 environment env-beta) runs story 8; venus (env-venus) holds an old thread of the repo, so each machine has a project id for it.
  const beta = await connect(hub, 'beta', 'env-beta', [threadOf(8, 'p-beta', { modelSelection: OPUS_WIRE })])
  const venus = await connect(hub, 'venus', 'env-venus', [threadOf(12, 'p-venus', { settledAt: iso('2026-11-05T11:58:00Z'), runs: [{ status: 'completed', ordinal: 1, requestedAt: iso('2026-11-05T11:00:30Z'), runId: 'run-12' }] })], options.venusCliPath === undefined ? {} : { cliPath: options.venusCliPath })
  return { hub, raw, machines: { beta, venus } }
}

const verb = (r: Rig, story: number, name: string, body: unknown = {}): Promise<Response> => fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(story))}:${name}`, { method: 'POST', headers: auth, body: JSON.stringify(body) })
const warn = (): void => undefined

describe('docketship#2231: the launch verbs on rows/{id}', () => {
  it('declares every launch verb on the rows service', () => {
    for (const name of LAUNCH_VERBS) expect(Object.keys(serviceSchemas.rows), name).toContain(name)
  })

  it('answers each launch verb with 403 and sends nothing when the hub is read-only', async () => {
    const r = await rig({ allowCommands: false })
    for (const name of LAUNCH_VERBS) expect((await verb(r, 7, name, name === 'answer-with-text' ? { text: 'x' } : {})).status, name).toBe(403)
    expect(r.machines.beta?.launches).toEqual([])
    expect(r.machines.venus?.launches).toEqual([])
  })

  it('start sends launch to the machine whose T3 environment id the page sent, and returns the row', async () => {
    const r = await rig()
    const res = await verb(r, 7, 'start', { environmentId: 'env-venus' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: keyOf(7) })
    expect(r.machines.beta?.launches).toEqual([])
    const [sent] = r.machines.venus?.launches ?? []
    // The hub sends the repo, not a project id: the agent finds the project in its own T3. The thread id is a `dk.` id for the subject; the brief is the Start brief for story 7.
    expect(sent).not.toHaveProperty('projectId')
    expect(sent).toMatchObject({ kind: 'launch', modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' }, launch: { subjectKey: keyOf(7), kind: 'start' } })
    expect(subjectOf(sent?.threadId ?? '')).toBe(keyOf(7))
    expect(sent?.brief).toContain('Story 7')
    expect(sent?.worktree).toMatchObject({ strategy: 'new', baseBranch: 'develop', branch: 'story/E1-7-story-7', prepare: { repo: REPO, id: expect.any(String) as string, branchPrefix: 'story' } })
  })

  it('start with no environmentId goes to the configured default machine', async () => {
    const r = await rig({ defaultMachine: 'venus' })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    expect(r.machines.venus?.launches).toHaveLength(1)
    expect(r.machines.beta?.launches).toEqual([])
  })

  // docketship#3680: the hub renders the brief with its own Node path; a machine other than the default one cannot run that path (exit 127), so its picker commands name `node`.
  describe('docketship#3680: the picker commands in a brief name the launch machine\'s Node', () => {
    const cliJs = fileURLToPath(new URL('../../../src/cli.js', import.meta.url))
    const hubCommand = `${process.execPath} ${cliJs} `
    // Each text before a `<cli.js> ` must end in a bare `node `, not the tail of the hub's `<dir>/bin/node `.
    const expectBareNode = (brief: string | undefined): void => {
      const heads = (brief ?? '').split(`${cliJs} `).slice(0, -1)
      expect(heads.length).toBeGreaterThan(0)
      for (const head of heads) expect(head).toMatch(/(^|[^/\w])node $/)
    }

    // vitest.config.ts pins each picker command to a bare `docketship <subcommand>`; this block needs the path-naming default that production renders.
    const PICKER_COMMAND_ENV = ['DOCKETSHIP_ISSUE_STATUS', 'DOCKETSHIP_VERIFY_LIVE', 'DOCKETSHIP_BODY_TEMPLATE', 'DOCKETSHIP_POLICY', 'DOCKETSHIP_STORY_RELATED', 'DOCKETSHIP_STORY_FILE', 'DOCKETSHIP_BRIEF', 'DOCKETSHIP_RUN', 'DOCKETSHIP_RAPTOR', 'DOCKETSHIP_LESSON', 'DOCKETSHIP_GH_GET', 'DOCKETSHIP_RULE', 'DOCKETSHIP_GH_TOKEN_COMMAND', 'DOCKETSHIP_SANDBOX_UP']
    beforeEach(() => { for (const name of PICKER_COMMAND_ENV) vi.stubEnv(name, undefined) })
    afterEach(() => { vi.unstubAllEnvs() })

    it('a launch on the default machine keeps the hub\'s own Node path', async () => {
      const r = await rig({ defaultMachine: 'venus', freshIssues: true })
      expect((await verb(r, 7, 'start', { environmentId: 'env-venus' })).status).toBe(200)
      const [sent] = r.machines.venus?.launches ?? []
      expect(sent?.brief).toContain(hubCommand)
    })

    it('a launch on another machine names `node` in every picker command, and no brief line keeps the hub\'s path', async () => {
      const r = await rig({ freshIssues: true })
      expect((await verb(r, 7, 'start', { environmentId: 'env-venus' })).status).toBe(200)
      const [sent] = r.machines.venus?.launches ?? []
      expectBareNode(sent?.brief)
      expect(sent?.brief).not.toContain(process.execPath)
    })

    it('an autostart launch picked onto another machine names `node` too', async () => {
      const r = await rig({ freshIssues: true })
      expect((await verb(r, 7, 'start', { autostart: true, environmentId: 'env-venus' })).status).toBe(200)
      const [sent] = r.machines.venus?.launches ?? []
      expectBareNode(sent?.brief)
      expect(sent?.brief).not.toContain(process.execPath)
    })
  })

  // docketship#3686: the hub names its own checkout's cli.js after `node`; a machine whose agent reports another path runs that one.
  describe('docketship#3686: a brief for another machine names that machine\'s own cli.js', () => {
    const hubCliJs = fileURLToPath(new URL('../../../src/cli.js', import.meta.url))
    const venusCliJs = '/opt/example/live/dist/cli.js'
    const PICKER_COMMAND_ENV = ['DOCKETSHIP_ISSUE_STATUS', 'DOCKETSHIP_VERIFY_LIVE', 'DOCKETSHIP_BODY_TEMPLATE', 'DOCKETSHIP_POLICY', 'DOCKETSHIP_STORY_RELATED', 'DOCKETSHIP_STORY_FILE', 'DOCKETSHIP_BRIEF', 'DOCKETSHIP_RUN', 'DOCKETSHIP_RAPTOR', 'DOCKETSHIP_LESSON', 'DOCKETSHIP_GH_GET', 'DOCKETSHIP_RULE', 'DOCKETSHIP_GH_TOKEN_COMMAND', 'DOCKETSHIP_SANDBOX_UP']
    beforeEach(() => { for (const name of PICKER_COMMAND_ENV) vi.stubEnv(name, undefined) })
    afterEach(() => { vi.unstubAllEnvs() })

    it('names `node <venus cli.js>` in every picker command and keeps no hub path', async () => {
      const r = await rig({ freshIssues: true, venusCliPath: venusCliJs })
      expect((await verb(r, 7, 'start', { environmentId: 'env-venus' })).status).toBe(200)
      const [sent] = r.machines.venus?.launches ?? []
      expect(sent?.brief).toContain(`node ${venusCliJs} issue-status `)
      expect(sent?.brief).not.toContain(hubCliJs)
      expect(sent?.brief).not.toContain(process.execPath)
    })

    it('an autostart launch picked onto venus names venus\'s cli.js too', async () => {
      const r = await rig({ freshIssues: true, venusCliPath: venusCliJs })
      expect((await verb(r, 7, 'start', { autostart: true, environmentId: 'env-venus' })).status).toBe(200)
      const [sent] = r.machines.venus?.launches ?? []
      expect(sent?.brief).toContain(`node ${venusCliJs} issue-status `)
      expect(sent?.brief).not.toContain(hubCliJs)
    })

    it('a launch on the default machine keeps the hub\'s cli.js whatever its hello names', async () => {
      const r = await rig({ defaultMachine: 'venus', freshIssues: true, venusCliPath: venusCliJs })
      expect((await verb(r, 7, 'start', { environmentId: 'env-venus' })).status).toBe(200)
      const [sent] = r.machines.venus?.launches ?? []
      expect(sent?.brief).toContain(`${process.execPath} ${hubCliJs} `)
    })
  })

  it('answers 404 and sends nothing for an environment id no connected agent reported', async () => {
    const r = await rig()
    expect((await verb(r, 7, 'start', { environmentId: 'env-unknown' })).status).toBe(404)
    expect(r.machines.beta?.launches).toEqual([])
    expect(r.machines.venus?.launches).toEqual([])
  })

  it('answers 409 when the verb is not available on the row (admission), sending nothing', async () => {
    const r = await rig()
    // Story 8 holds a running thread: its row offers no Start.
    expect((await verb(r, 8, 'start')).status).toBe(409)
    expect(r.machines.beta?.launches).toEqual([])
  })

  it('answers 400 for an answer-with-text press with no text, and for a model no catalog lists', async () => {
    const r = await rig()
    expect((await verb(r, 7, 'answer-with-text', {})).status).toBe(400)
    expect((await verb(r, 7, 'start', { modelSelection: { instanceId: 'nope', model: 'x' } })).status).toBe(400)
    expect(r.machines.beta?.launches).toEqual([])
  })

  it('docketship#4415: an answer-with-text press that carries a Run box message marks the story with a comment that holds none of the output', async () => {
    const step = `<!-- docketship:run ${JSON.stringify({ when: { kind: 'after-merge', pr: 50, base: 'develop' }, where: { machine: 'beta', repo: REPO, ref: 'develop', dir: '.' }, command: 'pulumi up --stack dev', changes: 'one alarm' })} -->`
    const writes: string[][] = []
    const r = await rig({ comments7: [step], gh: fakeGitHub({ run: (args) => { if (args[0] === 'issue' && args[1] === 'comment') writes.push([...args]); return '' } }) })
    const res = await verb(r, 7, 'answer-with-text', { text: 'Ran `pulumi up --stack dev` at develop on beta:\n\nsecret-looking-output 123' })
    expect(res.status).toBe(200)
    await vi.waitFor(() => expect(writes).toHaveLength(1))
    expect(writes[0]?.slice(0, 5)).toEqual(['issue', 'comment', '7', '--repo', REPO])
    expect(writes[0]?.[6]).toMatch(/^<!-- docketship:run-output -->\n/)
    expect(writes[0]?.[6]).not.toContain('secret-looking-output')
  })

  it('answers 503, not 404, for an environment whose agent reported before and is now disconnected', async () => {
    const r = await rig()
    r.machines.venus?.disconnect()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect((await verb(r, 7, 'start', { environmentId: 'env-venus' })).status).toBe(503)
    expect((await verb(r, 7, 'start', { environmentId: 'env-never-reported' })).status).toBe(404)
    expect(r.machines.venus?.launches).toEqual([])
  })

  describe('the thread cap and the shared start queue', () => {
    it('holds the cap across rows: concurrent presses on different rows launch at most cap minus running, and queue the rest', async () => {
      // Cap 3 with story 8 running on beta leaves room for 2 of the 3 presses; the agent shows no new thread to the hub during the test, as before a snapshot reports it.
      const r = await rig({ maxThreads: 3 })
      const statuses = (await Promise.all([7, 9, 10].map((story) => verb(r, story, 'start')))).map((res) => res.status)
      expect(statuses).toEqual([200, 200, 200])
      expect(r.machines.beta?.launches).toHaveLength(2)
      expect(queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))).toHaveLength(1)
    })

    it('holds the cap for a press that arrives after the earlier launches answered but before their threads show', async () => {
      const r = await rig({ maxThreads: 2 })
      expect((await verb(r, 7, 'start')).status).toBe(200)
      expect((await verb(r, 9, 'start')).status).toBe(200)
      expect(r.machines.beta?.launches).toHaveLength(1)
      expect(queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))).toEqual([keyOf(9)])
    })

    it('queues a Start over the cap in the shared queue, sends no launch, and a bridge reads the queued press', async () => {
      const r = await rig({ maxThreads: 1 })
      // Beta's story 8 thread is the one running thread.
      const res = await verb(r, 7, 'start')
      expect(res.status).toBe(200)
      expect(r.machines.beta?.launches).toEqual([])
      expect(queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))).toEqual([keyOf(7)])
    })

    it('answers 409 to a second Start on a row whose press is queued, and the queue keeps the first press', async () => {
      const r = await rig({ maxThreads: 1 })
      expect((await verb(r, 7, 'start')).status).toBe(200)
      const second = await verb(r, 7, 'start', { environmentId: 'env-venus' })
      expect(second.status).toBe(409)
      expect(queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))).toEqual([keyOf(7)])
    })

    it('start-now launches a queued press past the cap, takes the press out of the queue and releases the claim', async () => {
      const r = await rig({ maxThreads: 1 })
      await verb(r, 7, 'start')
      const res = await verb(r, 7, 'start-now')
      expect(res.status).toBe(200)
      expect(r.machines.beta?.launches).toHaveLength(1)
      expect(queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))).toEqual([])
      // The claim is free again: another holder takes it.
      expect(await r.raw.claimLease(`start-queue:claim:${keyOf(7)}`, 'alpha', 1000)).toBe(true)
    })

    it('start-now answers 409 and launches nothing when a bridge holds the press\'s claim', async () => {
      const r = await rig({ maxThreads: 1 })
      await verb(r, 7, 'start')
      expect(await r.raw.claimLease(`start-queue:claim:${keyOf(7)}`, 'alpha', 60_000)).toBe(true)
      expect((await verb(r, 7, 'start-now')).status).toBe(409)
      expect(r.machines.beta?.launches).toEqual([])
      expect(queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))).toEqual([keyOf(7)])
    })
  })

  describe('the launch record', () => {
    it('is written to the shared launch set under the hub\'s owner, where a bridge reads it, with the in-flight fields', async () => {
      const r = await rig()
      await verb(r, 7, 'start')
      const shared = await readSharedLedger(r.raw, warn)
      const launch = shared.launches.find((l) => l.subjectKey === keyOf(7))
      expect(launch).toMatchObject({ kind: 'start', attempts: 1, attemptedAt: '2026-11-06T12:00:00.000Z', errorCode: null, owner: expect.stringMatching(/^hub:/) as string })
      expect(subjectOf(launch?.threadId ?? '')).toBe(keyOf(7))
    })

    it('records a failed launch with its error code, so the row offers Retry, and answers 503 for an unreachable T3', async () => {
      const r = await rig()
      r.machines.beta!.answer = () => ({ error: { code: 't3-unreachable', message: 'T3 is not answering' } })
      const res = await verb(r, 7, 'start')
      expect(res.status).toBe(503)
      const launch = (await readSharedLedger(r.raw, warn)).launches.find((l) => l.subjectKey === keyOf(7))
      expect(launch).toMatchObject({ errorCode: 't3-unreachable', errorText: expect.stringContaining('not answering') as string })
    })

    it('two concurrent Start presses on one row with no request id launch once and the other answers 409', async () => {
      const r = await rig()
      const statuses = (await Promise.all([verb(r, 7, 'start'), verb(r, 7, 'start')])).map((res) => res.status).sort()
      expect(statuses).toEqual([200, 409])
      expect(r.machines.beta?.launches).toHaveLength(1)
    })

    it('a Start press after an earlier one launched, before its thread shows, answers 409 and launches nothing more', async () => {
      const r = await rig()
      expect((await verb(r, 7, 'start')).status).toBe(200)
      expect((await verb(r, 7, 'start')).status).toBe(409)
      expect(r.machines.beta?.launches).toHaveLength(1)
    })

    it('a second Start press with the same request id launches once and answers the same row', async () => {
      const r = await rig()
      const first = await verb(r, 7, 'start', { requestId: 'press-1' })
      const second = await verb(r, 7, 'start', { requestId: 'press-1' })
      expect([first.status, second.status]).toEqual([200, 200])
      expect(r.machines.beta?.launches).toHaveLength(1)
    })
  })

  describe('model selection', () => {
    it('retries the launch on another provider instance when T3 reports the chosen one disabled for the project', async () => {
      const r = await rig()
      r.machines.beta!.answer = (_command, n) => (n === 1 ? { error: { code: 'invalid', message: 'Provider instance "claudeAgent" is disabled for project p-beta.' } } : { threadId: `thr-new-${n}` })
      expect((await verb(r, 7, 'start')).status).toBe(200)
      const sent = r.machines.beta?.launches ?? []
      expect(sent).toHaveLength(2)
      expect(sent[0]?.modelSelection?.instanceId).toBe('claudeAgent')
      expect(sent[1]?.modelSelection).toMatchObject({ instanceId: 'claudeAgent_example-org', model: 'claude-sonnet-5-5' })
      // Both attempts reuse the one thread id, so a thread T3 already made is not made twice (each is its own link command, so the agent's reply cache does not answer the second with the first's error).
      expect(sent[1]?.threadId).toBe(sent[0]?.threadId)
      // docketship#4405: the hub names the command id of a launch, so the second send takes a new one.
      expect(sent[1]?.requestId).not.toBe(sent[0]?.requestId)
    })

    it('the follow-up model of reply is the hub\'s selector pick: lower than the thread\'s tier, sent on the message', async () => {
      const r = await rig({ modelSelect: async () => ({ modelSelection: SONNET, tier: 'daily', tierSource: 'rule', lane: 'claude', percents: [], notes: [] }) })
      // The hub launched the thread with Opus (the record of the model it sent), and T3 reports the thread still on Opus.
      await verb(r, 7, 'start', { modelSelection: OPUS })
      const sent = r.machines.beta?.launches[0]
      await Promise.resolve(r.machines.beta?.push([threadOf(7, 'p-beta', { threadId: sent?.threadId ?? '', modelSelection: OPUS_WIRE })]))
      await new Promise((resolve) => setTimeout(resolve, 100))
      const res = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(7))}:reply`, { method: 'POST', headers: auth, body: JSON.stringify({ text: 'continue' }) })
      expect(res.status).toBe(200)
      const message = r.machines.beta?.inbox.find((m) => m.kind === 'message')
      expect(message).toMatchObject({ text: 'continue', modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' } })
    })
  })
})
