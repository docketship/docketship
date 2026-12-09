// docketship#3804: a quota relaunch whose rule picks instance B launches on B. The hub's launch runner reads a story whose thread ended on a quota error on instance A, picks instance B (#3803),
// and the launch verb sends B to the agent (#3802 then translates it per machine). A real hub over a memory store with a fake agent that records the model it receives. No test starts T3 or `gh`.
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { ThreadSchema } from '@docketship/contracts'
import type { z } from 'zod'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const NOW = '2026-11-06T12:00:00.000Z'
const iso = (text: string): string => new Date(text).toISOString()
const b64 = (text: string): string => Buffer.from(text).toString('base64url')
const keyOf = (story: number): string => `story:${REPO}#${story}`
const MODELS = [{ model: 'claude-sonnet-5-5', label: 'Sonnet' }]
const PROVIDERS = [
  { instanceId: 'claudeAgent_a', label: 'Claude (a)', models: MODELS },
  { instanceId: 'claudeAgent_b', label: 'Claude (b)', models: MODELS },
]

const story = (number: number): MirrorIssue => ({
  number, title: `Story ${number}`, state: 'open', stateReason: null, body: `## Done when\n- [ ] it works (${number})\n\n## Won't\n- Anything else.\n`, url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z', createdAt: '2026-11-01T08:00:00Z', labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }], comments: [],
  parent: { number: 1, state: 'open', labels: ['epic'] },
})
const epic: MirrorIssue = { ...story(1), title: 'EPIC: all', labels: [{ name: 'epic', color: '0e8a16' }], parent: null }
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }

type AgentThread = z.infer<typeof ThreadSchema>
const QUOTA_THREAD = `dk.${b64(keyOf(7))}.0001`
const failedThread: AgentThread = {
  threadId: QUOTA_THREAD, title: 'Work story 7', projectId: 'p-beta', createdAt: iso('2026-11-06T11:00:00Z'), updatedAt: iso('2026-11-06T11:30:00Z'), settledAt: null, archivedAt: null, deletedAt: null,
  branch: 'story/7-x', worktreePath: '/tmp/wt-7', parentThreadId: null,
  runs: [{ status: 'failed', ordinal: 1, requestedAt: iso('2026-11-06T11:00:30Z'), runId: null, error: 'Claude API rate limit reached. Try again later.' }],
  messages: [{ id: 'm1', role: 'user', createdAt: iso('2026-11-06T11:00:10Z'), text: 'Work story 7', streaming: false, createdBy: null }],
  openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null,
}

const hubs: RunningHub[] = []
const sockets: WebSocket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const hub of hubs.splice(0)) await hub.stop()
})

interface Sent { kind: string; requestId?: string; threadId?: string; modelSelection?: { instanceId: string; model: string }; launch?: { subjectKey: string; kind: string }; worktree?: { branch?: string } }

async function quotaRig(lines: string[], providers = PROVIDERS) {
  const raw = createMemoryStateStore()
  const hubStore = openHubStore({ path: ':memory:' })
  const mirror = createHubMirrorStore(hubStore, () => undefined)
  const issues = [epic, story(7)]
  await mirror.saveIssues(REPO, issues, issues.map((i) => i.number), [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, META)
  const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autostart: null } } }
  // The thread ran on account A; the saved default model is A too, so a launch that ignores the rule's pick lands on A.
  const held = new Map([[QUOTA_THREAD, { instanceId: 'claudeAgent_a', model: 'claude-sonnet-5-5' }]])
  const hub = await startHubServer({
    hubStore,
    port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: (line: string) => lines.push(line), ledgerPollMs: 20, allowCommands: true, now: () => Date.parse(NOW),
    rows: { now: () => new Date(NOW), policy: () => policy },
    automationOwner: { holds: async () => true },
    automationTickMs: 3_600_000,
    launch: {
      defaultMachine: 'beta',
      sentModels: { get: (id: string) => held.get(id), set: (id: string, model: { instanceId: string; model: string }) => void held.set(id, model) },
      config: {
        default: { modelSelection: { instanceId: 'claudeAgent_a', model: 'claude-sonnet-5-5' }, runtimeMode: 'full-access', interactionMode: 'default', baseBranch: 'develop' },
        projects: {}, providers, maxThreads: 4,
      },
    },
  } as unknown as Parameters<typeof startHubServer>[0]) as RunningHub & { launchRunner?: { pass(): Promise<{ launched: string[] }> } }
  hubs.push(hub)
  const launches: Sent[] = []
  const socket = new WebSocket(`${hub.url.replace('http', 'ws')}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as Sent
    if (message.requestId === undefined) return
    if (message.kind !== 'launch') return void socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: {} }))
    launches.push(message)
    const record = { threadId: message.threadId, subjectKey: message.launch?.subjectKey ?? '', kind: message.launch?.kind ?? 'start', commandId: message.requestId, branch: message.worktree?.branch ?? null, createdAt: NOW, attemptedAt: NOW, sentAt: NOW, attempts: 1, step: 'thread', errorCode: null, errorText: null, dismissedAt: null }
    socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: { threadId: message.threadId, launch: record } }))
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: 'env-beta', bootId: 'boot-beta', lastSeq: 0 }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [failedThread] }))
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const page = (await (await fetch(`${hub.url}/api/threads?$limit=100`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()) as { data?: Array<{ machineId: string }> }
    if ((page.data ?? []).some((t) => t.machineId === 'beta')) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return { launches, hub, pass: () => hub.launchRunner!.pass() }
}

describe('a quota relaunch launches on the instance its rule picked (docketship#3804)', () => {
  it('sends instance B to the agent, where the saved default is A', async () => {
    const lines: string[] = []
    const r = await quotaRig(lines)
    expect((await r.pass()).launched).toEqual([keyOf(7)])
    expect(r.launches.map((l) => l.modelSelection?.instanceId)).toEqual(['claudeAgent_b'])
    expect(r.launches[0]?.modelSelection?.model).toBe('claude-sonnet-5-5')
  })

  it('ignores a picked instance the catalog lacks, logs it, and launches on the selector\'s instance', async () => {
    const lines: string[] = []
    const r = await quotaRig(lines, [PROVIDERS[0]!, { instanceId: 'claudeAgent_c', label: 'Claude (c)', models: [{ model: 'other-model', label: 'Other' }] }])
    expect((await r.pass()).launched).toEqual([keyOf(7)])
    expect(r.launches.map((l) => l.modelSelection?.instanceId)).toEqual(['claudeAgent_a'])
    expect(lines.filter((l) => l.includes('is ignored'))).toHaveLength(1)
  })

  it('does not let a page press set the instance: an HTTP body carrying instanceId launches on the saved default', async () => {
    const r = await quotaRig([])
    const res = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(7))}:start-new`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ instanceId: 'claudeAgent_b' }) })
    expect(res.status).toBe(200)
    expect(r.launches.map((l) => l.modelSelection?.instanceId)).toEqual(['claudeAgent_a'])
  })
})
