// docketship#5307: the `heal:cause-cleared` retry of a `t3-unreachable` launch waits until the failed launch's machine reports that T3 answers. Before this, the hub read the cause as cleared
// whenever any agent was connected (`projectResolves`), so a launch that failed because T3 was down on the machine retried while T3 was still down. This file is the test the filed story names (`testOf`).
// The agent side is a hand-written WebSocket over the real agent link, which sends the `health` message the agent sends (packages/agent/src/agent.ts `setHealth`); the launch runner's probes are wired
// as `serve.ts` wires them.
import type { Server } from 'node:http'
import { WebSocket } from 'ws'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createMemoryThreadStore, type AgentLink } from '../../../packages/hub/src/index.ts'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { listenHub } from '../../helpers/hub-listen.js'
import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { issueFacts } from '../../helpers/row-feed.js'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type LaunchRecord } from '../../../src/core/model.js'
import type { HealRepair } from '../../../src/core/heal.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const REPO = 'acme/widgets'
const SUBJECT = `story:${REPO}#1`
const MACHINE = 'beta'

const servers: Server[] = []
const links: AgentLink[] = []
const sockets: WebSocket[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  for (const link of links) link.close()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

async function startLink(): Promise<{ link: AgentLink; port: number }> {
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 5000, log: () => {}, newId: (() => { let n = 0; return () => `req-${++n}` })() })
  links.push(link)
  const { server, port } = await listenHub(createHubApp({ token: 'test-token', version: '1', link }))
  servers.push(server)
  return { link, port }
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000
  while (!done()) {
    if (Date.now() > deadline) throw new Error('condition not met')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** An agent on `machineId` that connects and sends a forced `health` message, as the real agent does on connect. */
async function agent(port: number, machineId: string, t3Reachable: boolean): Promise<{ socket: WebSocket; health(ok: boolean): void }> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: { Authorization: 'Bearer test-token' } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  const health = (ok: boolean): void => socket.send(JSON.stringify({ v: 1, kind: 'health', ok, t3Reachable: ok, ...(ok ? {} : { detail: 'T3 unreachable at http://127.0.0.1:3773: TypeError: fetch failed' }) }))
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId, agentVersion: '0', t3EnvironmentId: null, bootId: `boot-${machineId}`, lastSeq: 0, commandKinds: [] }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [] }))
  health(t3Reachable)
  return { socket, health }
}

/** A Start on `machine` that failed because T3 did not answer, whose ordinary retry is spent: the input the cause-cleared heal acts on. */
const failed: LaunchRecord = {
  threadId: 'thr-1', subjectKey: SUBJECT, kind: 'start', commandId: null, attempts: 1, branch: null, args: {}, createdAt: '2026-10-09T09:00:00.000Z', attemptedAt: '2026-10-09T09:00:00.000Z',
  sentAt: '2026-10-09T09:00:00.000Z', step: 'thread', errorCode: 't3-unreachable', errorText: 'T3 unreachable at http://127.0.0.1:3773: TypeError: fetch failed', dismissedAt: null, machine: MACHINE,
} as LaunchRecord
const retrySpent: AutomationRecord = { threadId: 'thr-1', rule: 'retry', key: SUBJECT, value: null, at: '2026-10-09T10:00:00.000Z' } as AutomationRecord

function runner(link: AgentLink) {
  const automation: AutomationRecord[] = [retrySpent]
  const launched: string[] = []
  const repairs: HealRepair[] = []
  const launch = createLaunchRunner({
    sources: withRowFeed({
      github: () => ({ issues: [issueFacts(REPO, 1)], prs: [], envs: [], problem: null }),
      threads: () => [],
      ledger: () => ({ launches: [failed], snoozes: [], automation: [...automation], adopted: {} }),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } }) as never,
      startQueue: () => [],
      autostartRepos: () => null,
      disabledRepos: () => [],
      threadLimitPrefs: () => ({}),
      autostartLaunches: () => [],
      settle: async () => undefined,
    }, () => NOW),
    holds: async () => true,
    launch: async (key, op) => {
      launched.push(`${key} ${op}`)
      return { queued: false }
    },
    admits: async () => undefined,
    stop: async () => undefined,
    restore: async () => undefined,
    startNow: async () => undefined,
    dropPress: async () => undefined,
    effects: createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW }),
    machine: MACHINE,
    maxThreads: 4,
    now: () => NOW,
    automation: { record: async (_id: string, record: AutomationRecord) => void automation.push(record), mark: async () => undefined },
    dismissLaunch: async () => true,
    newId: (() => { let n = 0; return () => `id-${++n}` })(),
    escalate: async (repair) => void repairs.push(repair),
    // As serve.ts wires the launch runner's probes.
    probes: { instanceEnabled: () => true, projectResolves: () => link.connected().length > 0, t3Answers: (machine) => link.t3Answers(machine) },
    warn: () => undefined,
  })
  const healed = () => automation.filter((r) => r.rule === 'heal:cause-cleared').map((r) => [r.threadId, r.key])
  return { launch, launched, repairs, healed }
}

describe('the cause-cleared heal of a t3-unreachable launch (docketship#5307)', () => {
  it('does not retry while the failed launch\'s machine reports T3 unreachable, and retries once when it reports T3 answering', async () => {
    const { link, port } = await startLink()
    const beta = await agent(port, MACHINE, false)
    await until(() => link.connected().includes(MACHINE) && !link.t3Answers(MACHINE))
    const r = runner(link)

    await r.launch.pass()
    expect(r.launched).toEqual([])
    expect(r.healed()).toEqual([])
    expect(r.repairs).toEqual([])

    beta.health(true)
    await until(() => link.t3Answers(MACHINE))
    await r.launch.pass()
    expect(r.launched).toEqual([`${SUBJECT} retry`])
    expect(r.healed()).toEqual([[SUBJECT, 't3-unreachable']])
    expect(r.repairs.map((x) => [x.subject, x.invariant, x.cause])).toEqual([[SUBJECT, 'cause-cleared', 't3-unreachable']])

    await r.launch.pass()
    expect(r.launched).toHaveLength(1)
  })

  it('does not retry while another machine\'s agent is connected but the failed launch\'s machine reports T3 unreachable', async () => {
    const { link, port } = await startLink()
    await agent(port, MACHINE, false)
    await agent(port, 'gamma', true)
    await until(() => link.connected().length === 2 && !link.t3Answers(MACHINE))
    const r = runner(link)
    await r.launch.pass()
    expect(r.launched).toEqual([])
    expect(r.healed()).toEqual([])
  })

  it('retries on another machine whose T3 answers once the failed launch\'s machine has disconnected', async () => {
    const { link, port } = await startLink()
    const beta = await agent(port, MACHINE, false)
    await agent(port, 'gamma', true)
    await until(() => link.connected().length === 2)
    beta.socket.close()
    await until(() => !link.connected().includes(MACHINE))
    const r = runner(link)
    await r.launch.pass()
    expect(r.launched).toEqual([`${SUBJECT} retry`])
    expect(r.healed()).toEqual([[SUBJECT, 't3-unreachable']])
  })

  it('does not retry while no connected agent reports T3 answering', async () => {
    const { link, port } = await startLink()
    const beta = await agent(port, MACHINE, true)
    await until(() => link.t3Answers(MACHINE))
    beta.socket.close()
    await until(() => link.connected().length === 0)
    expect(link.t3Answers(MACHINE)).toBe(false)
    expect(link.t3Answers(undefined)).toBe(false)
    const r = runner(link)
    await r.launch.pass()
    expect(r.launched).toEqual([])
  })
})
