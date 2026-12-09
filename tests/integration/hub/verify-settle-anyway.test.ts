// docketship#4791: a `verify-failed` story row offers Settle anyway. The settle ends the thread, and the thread's done claim does not close the story, because its verify command did not pass.
// The HTTP test reads the row, presses `rows/{id}:settle` and reads the row again over a real hub; the agent is a raw WebSocket client that records the hub's commands. No test spawns `gh` or reaches T3.
import type { Server } from 'node:http'
import type { ThreadSchema } from '@docketship/contracts'
import { WebSocket } from 'ws'
import type { z } from 'zod'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { due } from '../../../src/core/automation.js'
import { deriveRows } from '../../../src/core/derive.js'
import { DEFAULT_BUDGETS, DEFAULT_REPO_POLICY, type AutomationRecord, type IssueFacts, type LaunchRecord, type PolicySnapshot, type PrSnapshot, type Row, type ThreadFacts } from '../../../src/core/model.js'
import { issue, iso, message, MIN, pr as prSnapshot, PR_URL, REPO, STORY, T0, THREAD, thread } from '../../helpers/runtime-fixtures.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const VERIFY = { cmd: 'pnpm typecheck', timeoutMs: 10 * MIN }
const BLOCK = 'done.\nYOU CAN SETTLE THIS ISSUE NOW.'
const SHA = 'a'.repeat(40)
const WITH_VERIFY: PolicySnapshot = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, verify: VERIFY } } }
const FAILED = `failed:${SHA}\nerror TS2345: bad`

type AgentThread = z.infer<typeof ThreadSchema>
const doneThread = (over: Partial<ThreadFacts> = {}): ThreadFacts => thread({ branch: 'story/5-x', messages: [message('m1', BLOCK)], ...over })
const reported = (facts: ThreadFacts): AgentThread => ({
  ...facts, title: 'Work story 5', projectId: 'p1', worktreePath: null, scheduledTasks: [], modelSelection: null, messages: [...facts.messages].reverse(), openUserInput: null,
} as unknown as AgentThread)
const LAUNCH = { threadId: THREAD, subjectKey: STORY, kind: 'start', commandId: 'c1', branch: null, createdAt: iso(-60 * MIN), attemptedAt: iso(-60 * MIN), sentAt: iso(-60 * MIN), step: 'thread', errorCode: null, errorText: null, dismissedAt: null, attempts: 1 } as unknown as LaunchRecord
const gate = (value: string): AutomationRecord => ({ threadId: THREAD, rule: 'verify-gate', key: 'm1', value, at: iso(-2 * MIN), status: 'sent' })

const ledgerOf = (automation: readonly AutomationRecord[]) => ({ launches: [LAUNCH], adopted: {}, snoozes: [], automation: [...automation] })

const OPEN_PR: Partial<IssueFacts> = { closingPrs: [{ repo: REPO, number: 7, url: PR_URL }] }

/** The story's row after the build thread was settled, with the gate records the hub holds. */
function settledRow(automation: readonly AutomationRecord[], policy: PolicySnapshot = WITH_VERIFY, story: Partial<IssueFacts> = {}, prs: PrSnapshot[] = []): { row: Row; closes: string[] } {
  const settled = doneThread({ settledAt: iso(-MIN) })
  const github = { issues: [issue(story)], prs, envs: [], problem: null }
  const rows = deriveRows({ github, t3: { threads: [settled], problem: null }, ledger: ledgerOf(automation), policy }, new Date(T0)).rows
  const row = rows.find((r) => r.key === STORY)
  if (row === undefined) throw new Error('no story row')
  const actions = due({ rows, bound: new Map([[STORY, [settled]]]), allThreads: new Map([[THREAD, settled]]), launches: [LAUNCH], automation, prs, policy, issues: github.issues, budgets: DEFAULT_BUDGETS, now: new Date(T0) })
  return { row, closes: actions.filter((a) => a.rule === 'close-claimed').map((a) => a.rule) }
}

const servers: Server[] = []
const sockets: WebSocket[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

async function startHub(automation: readonly AutomationRecord[]) {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  const mirrored: MirrorIssue = {
    number: 5, title: 'Story 5', state: 'open', stateReason: null, body: '## Done when\n- [ ] it works\n', url: `https://github.com/${REPO}/issues/5`,
    updatedAt: iso(-60 * MIN), createdAt: iso(-24 * 60 * MIN), labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }], comments: [],
    parent: { number: 4, state: 'open', labels: ['epic'] },
  }
  const meta: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }
  await mirror.saveIssues(REPO, [mirrored], [5], [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, meta)
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 2000, log: () => undefined, newId: (() => { let n = 0; return () => `req-${++n}` })() })
  const written: AutomationRecord[] = []
  const app = createHubApp({
    token: TOKEN, version: '1', github: createHubGithub({ store: state, repos: [REPO] }), link, allowCommands: true,
    rows: { now: () => new Date(T0), policy: () => WITH_VERIFY, ledger: () => ledgerOf([...automation, ...written]), ledgerVersion: () => written.length },
    automation: { record: async (_id, record) => void written.push(record), mark: async () => undefined },
  })
  const { server, port, base } = await listenHub(app)
  servers.push(server)
  const socket = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  const inbox: Array<{ kind: string; threadId?: string }> = []
  socket.on('message', (data) => {
    const sent = JSON.parse(String(data)) as { kind: string; threadId?: string; requestId?: string }
    inbox.push(sent)
    if (typeof sent.requestId === 'string') socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: sent.requestId, ok: true, result: {} }))
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: 'env-1', bootId: 'b', lastSeq: 0 }))
  let seq = 0
  /** Sends the agent's thread list and waits until the story row reads `need`. */
  const report = async (facts: ThreadFacts, need: string): Promise<Row> => {
    seq += 1
    socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq, reason: 'connect', threads: [reported(facts)] }))
    let last = ''
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const res = await fetch(`${base}/api/rows/${encodeURIComponent(STORY)}`, { headers: auth })
      const row = (await res.json()) as Row
      if (row.state?.facts.kind === 'needs-owner' && row.state.facts.need === need) return row
      last = JSON.stringify(row.state ?? row).slice(0, 400)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error(`the row never read ${need}: ${last}`)
  }
  const press = (verb: string): Promise<Response> => fetch(`${base}/api/rows/${encodeURIComponent(STORY)}:${verb}`, { method: 'POST', headers: auth, body: '{}' })
  return { report, press, inbox }
}

describe('docketship#4791: Settle anyway on a verify-failed story row', () => {
  it('the verify-failed row offers settle behind a confirmation, the press settles the thread, and the row then says verify did not pass and is not closed by the hub', async () => {
    const hub = await startHub([gate(FAILED)])
    const before = await hub.report(doneThread(), 'verify-failed')
    const settle = before.presentation.actions.find((a) => a.op === 'settle')
    expect(settle?.confirm).toMatch(/verify command did not pass/i)
    expect(settle?.confirm).toMatch(/story stays open/i)

    const res = await hub.press('settle')
    expect(res.status).toBe(200)
    expect(hub.inbox.filter((m) => m.kind === 'settle')).toMatchObject([{ threadId: THREAD }])

    const after = await hub.report(doneThread({ settledAt: iso(-MIN) }), 'done-claimed')
    expect(after.presentation.label).toMatch(/verify did not pass/i)
    expect(after.presentation.decision?.why).toContain('the verify command did not pass')
    expect(after.state.facts).not.toHaveProperty('autoClose')
  })

  it('the bridge plans no close for the settled thread\'s done claim', () => {
    const { row, closes } = settledRow([gate(FAILED)])
    expect(row.state.facts).toMatchObject({ kind: 'needs-owner', need: 'done-claimed', detail: expect.stringContaining('the verify command did not pass') })
    expect(row.presentation.label).toMatch(/verify did not pass/i)
    expect(closes).toEqual([])
  })

  // A build thread usually has its PR open by the time it claims done, so the story reads in review after the settle.
  it('says verify did not pass on a story that reads in review after the settle', () => {
    const { row, closes } = settledRow([gate(FAILED)], WITH_VERIFY, OPEN_PR)
    expect(row.state.facts).toMatchObject({ kind: 'in-review', verifyUnpassed: true })
    expect(row.presentation.label).toBe('In review: PR #7; verify did not pass')
    expect(closes).toEqual([])
  })

  it('leaves the in-review label alone when the gate passed', () => {
    expect(settledRow([gate(`passed:${SHA}`)], WITH_VERIFY, OPEN_PR).row.presentation.label).toBe('In review: PR #7')
  })

  // The hold reads the gate records, so a thread settled in T3, with no press on the row, is held the same way.
  it.each([
    ['not-run', 'not-run:agent-offline'],
    ['a first failure still waiting for the thread\'s fix', `sent-back:${SHA}:2:0\nerror`],
    ['a run still in flight', `running:1:${iso(5 * MIN)}`],
  ])('keeps the story open when the gate reads %s', (_name, value) => {
    const { row, closes } = settledRow([gate(value)])
    expect(row.presentation.label).toMatch(/verify did not pass/i)
    expect(closes).toEqual([])
  })

  it('keeps the story open when the repo policy no longer sets verify', () => {
    expect(settledRow([gate(FAILED)], { repos: { [REPO]: DEFAULT_REPO_POLICY } }).closes).toEqual([])
  })

  it('still closes a done claim when the gate passed for that claim', () => {
    const { row, closes } = settledRow([gate(`passed:${SHA}`)])
    expect(row.presentation.label).toBe('Thread says done')
    expect(closes).toEqual(['close-claimed'])
  })
})

// docketship#4824: the thread was settled before the hub recorded a run for the claim. The `verify-armed` records say whether the repo set `verify` at the settle (iso(-MIN)).
describe('docketship#4824: a done claim settled with no verify run', () => {
  const armed = (value: 'on' | 'off', at: string): AutomationRecord => ({ threadId: `verify-armed:${REPO.toLowerCase()}`, rule: 'verify-armed', key: null, value, at, status: 'sent' })
  const ON_BEFORE = armed('on', iso(-30 * MIN))
  const earlierPass: AutomationRecord = { ...gate(`passed:${SHA}`), key: 'm0', at: iso(-20 * MIN) }

  it('the HTTP row says verify has not run, and the hub does not close the story', async () => {
    const hub = await startHub([ON_BEFORE])
    const row = await hub.report(doneThread({ settledAt: iso(-MIN) }), 'done-claimed')
    expect(row.presentation.label).toBe('Thread says done; verify has not run')
    expect(row.presentation.decision?.why).toContain('the verify command has not run')
    expect(row.state.facts).not.toHaveProperty('autoClose')
  })

  it.each([
    ['the thread has no gate record', [ON_BEFORE]],
    ['the only passed record is for an earlier claim', [ON_BEFORE, earlierPass]],
    ['the hub has not yet recorded when the repo set verify', []],
  ])('plans no close when %s', (_name, automation) => {
    const { row, closes } = settledRow(automation)
    expect(row.presentation.label).toBe('Thread says done; verify has not run')
    expect(closes).toEqual([])
  })

  it('says verify has not run on a story that reads in review after the settle', () => {
    const { row } = settledRow([ON_BEFORE], WITH_VERIFY, OPEN_PR)
    expect(row.presentation.label).toBe('In review: PR #7; verify has not run')
  })

  // docketship#4861: a PR that only its `story/` head branch ties to the story also reads the settled claim as in review.
  it('says verify has not run when only the PR\'s head branch keeps the settled story in review', () => {
    const { row, closes } = settledRow([ON_BEFORE], WITH_VERIFY, {}, [prSnapshot({ headRef: 'story/5-x', closes: [] })])
    expect(row.state.facts).toMatchObject({ kind: 'in-review', verifyNotRun: true })
    expect(row.presentation.label).toBe('In review: PR #7; verify has not run')
    expect(closes).toEqual([])
  })

  it('keeps the hold when the repo drops verify after the settle', () => {
    const { closes } = settledRow([ON_BEFORE, armed('off', iso(0))], { repos: { [REPO]: DEFAULT_REPO_POLICY } })
    expect(closes).toEqual([])
  })

  it.each([
    ['was settled before the repo set verify', [armed('on', iso(0))], WITH_VERIFY],
    ['was settled while the repo had dropped verify', [ON_BEFORE, armed('off', iso(-10 * MIN)), armed('on', iso(0))], WITH_VERIFY],
    ['belongs to a repo that never set verify', [], { repos: { [REPO]: DEFAULT_REPO_POLICY } }],
  ])('still closes a claim that %s', (_name, automation, policy) => {
    const { row, closes } = settledRow(automation, policy)
    expect(row.presentation.label).toBe('Thread says done')
    expect(closes).toEqual(['close-claimed'])
  })
})
