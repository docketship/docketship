// docketship#4618 at the `docketship agent run` boundary: the lines the agent writes to its log when a hub `check` command arrives and is answered, and when its event loop is blocked.
// The hub is the fake WebSocket hub; the command handler, the socket and the loop-delay timer are the agent's own.
import { afterEach, describe, expect, it } from 'vitest'
import { agentCli, type AgentCliDeps, type AgentT3 } from '../../../packages/agent/src/cli.ts'
import { createCheckRuns } from '../../../packages/agent/src/check-runs.js'
import { CommandError, createT3Commands, createT3ThreadReader, type CheckRuns, type T3Commands } from '../../../packages/agent/src/index.js'
import type { DoneCheckRun } from '../../../src/done-check/done-check.js'
import { createFixture, fakeClient } from './agent-fixture.js'
import { startFakeHub } from './fake-hub.js'

const AT = '2026-10-09T12:00:00.000Z'
const SHA = 'a'.repeat(40)
const CHECK = { v: 1, kind: 'check', requestId: 'req-check-1', check: 'done-check', repo: 'acme/app', pr: 7, sha: SHA } as const

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** A running `agent run` whose done-check runs finish only when `finishRun` is called. */
async function running(options: { noCheckout?: boolean; commands?: T3Commands; sampling?: AgentCliDeps['sampling']; reader?: AgentT3['reader']; checksFor?: (write: (text: string) => void) => CheckRuns } = {}) {
  const hub = await startFakeHub()
  cleanups.push(() => hub.close())
  const fx = createFixture()
  cleanups.push(() => fx.close())
  const runs: Array<(run: DoneCheckRun) => void> = []
  const out: string[] = []
  const chunks: string[] = []
  const checks: CheckRuns = options.checksFor?.((text) => chunks.push(text)) ?? { checkoutFor: () => (options.noCheckout === true ? undefined : '/work/app'), run: () => new Promise<DoneCheckRun>((resolve) => runs.push(resolve)) }
  let stop: () => void = () => undefined
  const stopped = new Promise<void>((resolve) => {
    stop = resolve
  })
  const deps: AgentCliDeps = {
    env: { DOCKETSHIP_HUB_TOKEN: 'agent-test-token' },
    hostname: () => 'alpha.local',
    out: (line) => out.push(line),
    err: (line) => out.push(line),
    newId: () => 'generated-id',
    now: () => new Date(AT),
    untilStopped: () => stopped,
    t3: async () => ({
      reader: options.reader ?? createT3ThreadReader({ dbPath: fx.dbPath, now: () => new Date(AT), warn: () => undefined }),
      commands: options.commands ?? createT3Commands({ client: fakeClient().client, newId: () => 'generated-id', openThread: async () => undefined, environmentId: () => null, checks }),
      environmentId: null,
    }),
    ...(options.sampling === undefined ? {} : { sampling: options.sampling }),
    pollIntervalMs: 0,
  }
  const exit = agentCli(['run', '--hub', hub.url], deps)
  cleanups.push(async () => {
    stop()
    await exit
  })
  await hub.waitFor((m) => m.kind === 'hello')
  return {
    hub,
    out,
    runs,
    /** Every stdout line the run wrote: `deps.out` calls are one line each; a check run's IO writes raw stream chunks that may hold several lines or part of one. */
    stdoutLines: () => [...out, ...chunks.join('').split('\n')].filter((line) => line !== ''),
    checkLines: () => out.filter((line) => line.includes('req-check-1')),
    finishRun: () => runs[0]?.({ code: 1, outcome: null }),
  }
}

describe('docketship#4618: the agent log names each check command and its reply, with the time', () => {
  it('writes one timed line when a check command arrives, and one when it replies', async () => {
    const agent = await running()
    agent.hub.send(CHECK)
    await until(() => agent.runs.length === 1)
    const received = `${AT} agent: check done-check acme/app#7@aaaaaaa received (request req-check-1)`
    expect(agent.checkLines()).toEqual([received])

    agent.finishRun()
    await agent.hub.waitFor((m) => m.kind === 'reply' && m.requestId === 'req-check-1')
    await until(() => agent.checkLines().length === 2)
    expect(agent.checkLines()).toEqual([received, `${AT} agent: check done-check acme/app#7@aaaaaaa replied ok (request req-check-1)`])
  })

  it('names the error code and the first line of the message in a failed reply', async () => {
    const agent = await running({ noCheckout: true })
    agent.hub.send(CHECK)
    await until(() => agent.checkLines().length === 2)
    expect(agent.checkLines()[1]).toBe(`${AT} agent: check done-check acme/app#7@aaaaaaa replied error not-found: this machine has no checkout of acme/app (request req-check-1)`)
  })

  it('says the reply was not sent when the hub connection is gone', async () => {
    const agent = await running()
    agent.hub.send(CHECK)
    await until(() => agent.runs.length === 1)
    await agent.hub.close()
    await new Promise((resolve) => setTimeout(resolve, 50))
    agent.finishRun()
    await until(() => agent.checkLines().length === 2)
    expect(agent.checkLines()[1]).toBe(`${AT} agent: check done-check acme/app#7@aaaaaaa reply not sent, no hub connection: ok (request req-check-1)`)
  })

  it('writes a timed line naming the delay when the event loop is blocked for 1 second or more', async () => {
    const agent = await running()
    const blocked = (): string[] => agent.out.filter((line) => line.includes('event loop'))
    const from = performance.now()
    while (performance.now() - from < 1200) {
      // blocks the event loop
    }
    await until(() => blocked().length > 0)
    const match = /^2026-10-09T12:00:00\.000Z agent: event loop blocked: no timer ran for (\d+) ms$/.exec(blocked()[0] ?? '')
    expect(match).not.toBeNull()
    expect(Number(match?.[1])).toBeGreaterThanOrEqual(1200)
  })
})

// docketship#4663: every hub command kind other than `check` (#4618), `welcome` and `resume` (which are not commands) gets the same two lines.
const SHA2 = 'b'.repeat(40)
const OTHER_COMMANDS = [
  { kind: 'launch', title: 't', brief: 'b', worktree: { strategy: 'none' }, projectId: 'p1' },
  { kind: 'message', threadId: 'th-1', text: 'hi' },
  { kind: 'answer', threadId: 'th-1', text: 'yes' },
  { kind: 'settle', threadId: 'th-1' },
  { kind: 'interrupt', threadId: 'th-1' },
  { kind: 'delete', threadId: 'th-1' },
  { kind: 'open', threadId: 'th-1' },
  { kind: 'restore', threadId: 'th-1' },
  { kind: 'retire', threadId: 'th-1' },
  { kind: 'check-abort', repo: 'acme/app', pr: 7, sha: SHA2 },
  { kind: 'verify', repo: 'acme/app', branch: 'story/x', cmd: 'true', timeoutMs: 1000 },
  { kind: 'stop-wakes', threadId: 'th-1' },
  { kind: 'dismiss-question', threadId: 'th-1' },
  { kind: 'machine', op: 'probe' },
  { kind: 'worktree-clear', repo: 'acme/app', id: 'x', title: 'x' },
  { kind: 'worktree-dirty', repo: 'acme/app', branch: 'story/x' },
  { kind: 'worktrees-dirty', repo: 'acme/app', branches: ['story/x'] },
  { kind: 'receipt', threadId: 'th-1', messageId: 'm-1' },
  { kind: 'journey-run', ref: 'acme/map', sha: SHA2 },
  { kind: 'digest', threadId: 'th-1' },
] as const

/** A command handler that answers every command ok, or fails each with a two-line message. */
function stubCommands(fail: boolean): T3Commands {
  return {
    run: async () => {
      if (fail) throw new CommandError('not-found', 'no such thing\nsecond line')
      return {} as Awaited<ReturnType<T3Commands['run']>>
    },
  }
}

describe('docketship#4663: the agent log names each non-check hub command and its reply, with the time', () => {
  it.each(OTHER_COMMANDS.map((c) => [c.kind, c] as const))('writes a timed line when a %s command arrives and one when it replies ok', async (kind, command) => {
    const agent = await running({ commands: stubCommands(false) })
    agent.hub.send({ v: 1, requestId: `req-${kind}`, ...command })
    const lines = (): string[] => agent.out.filter((line) => line.includes(`req-${kind})`))
    await until(() => lines().length === 2)
    expect(lines()).toEqual([`${AT} agent: ${kind} received (request req-${kind})`, `${AT} agent: ${kind} replied ok (request req-${kind})`])
  })

  it.each(OTHER_COMMANDS.map((c) => [c.kind, c] as const))('names the error code and the first line of the message in a failed %s reply', async (kind, command) => {
    const agent = await running({ commands: stubCommands(true) })
    agent.hub.send({ v: 1, requestId: `req-${kind}`, ...command })
    const lines = (): string[] => agent.out.filter((line) => line.includes(`req-${kind})`))
    await until(() => lines().length === 2)
    expect(lines()[1]).toBe(`${AT} agent: ${kind} replied error not-found: no such thing (request req-${kind})`)
  })

  it('says the reply was not sent when the hub connection is gone', async () => {
    let finish: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      finish = resolve
    })
    const commands: T3Commands = { run: async () => (await gate, {} as Awaited<ReturnType<T3Commands['run']>>) }
    const agent = await running({ commands })
    agent.hub.send({ v: 1, requestId: 'req-digest', kind: 'digest', threadId: 'th-1' })
    await until(() => agent.out.some((line) => line.includes('digest received')))
    await agent.hub.close()
    await new Promise((resolve) => setTimeout(resolve, 50))
    finish()
    await until(() => agent.out.some((line) => line.includes('digest reply not sent')))
    expect(agent.out.filter((line) => line.includes('req-digest')).at(-1)).toBe(`${AT} agent: digest reply not sent, no hub connection: ok (request req-digest)`)
  })
})

// docketship#4712: the stdout lines that did not carry a time: a done-check report written through the check run's IO, a sampler warning, and the continuation lines of a multi-line error.
const ISO_LINE = /^2026-10-09T12:00:00\.000Z /

describe('docketship#4712: every stdout line of the agent carries the time', () => {
  it('starts each line of a multi-line done-check report with the time', async () => {
    const agent = await running({
      checksFor: (write) =>
        createCheckRuns({
          projects: () => [{ name: 'app', dir: '/work/app', tracker: 'github acme/app' }],
          execute: async (_argv, io) => {
            io.out('docketship done-check at acme/app#7\nsecond report line\n')
            io.out('third line, written in two parts, ')
            io.out('finished here\n')
            return { code: 0, outcome: null }
          },
          io: () => ({ out: write }) as never,
          now: () => new Date(AT),
        }),
    })
    agent.hub.send(CHECK)
    await agent.hub.waitFor((m) => m.kind === 'reply' && m.requestId === 'req-check-1')
    const report = agent.stdoutLines().filter((line) => /second report|third|finished|done-check at/.test(line) && !line.includes('req-check-1'))
    expect(report).toHaveLength(3)
    for (const line of report) expect(line).toMatch(ISO_LINE)
    expect(report[2]).toBe(`${AT} third line, written in two parts, finished here`)
  })

  it('starts the stdout line of a failed token sample with the time', async () => {
    const agent = await running({ sampling: async () => ({ cswapList: async () => { throw new Error('cswap down') } }) })
    agent.hub.send({ v: 1, kind: 'welcome', accepts: ['samples'], usageSalt: 'salt' })
    await until(() => agent.stdoutLines().some((line) => line.includes('token sample failed')))
    const lines = agent.stdoutLines().filter((line) => line.includes('token sample failed'))
    expect(lines[0]).toBe(`${AT} agent: token sample failed: cswap down`)
  })

  it('starts each line of a multi-line error the agent logs with the time', async () => {
    const failure = new Error('boom')
    failure.stack = 'Error: boom\n    at first (a.ts:1)\n    at second (b.ts:2)'
    const agent = await running({ reader: { read: async () => { throw failure } } as AgentT3['reader'] })
    await until(() => agent.stdoutLines().some((line) => line.includes('at second')))
    const stack = agent.stdoutLines().filter((line) => /boom|at first|at second/.test(line))
    expect(stack).toHaveLength(3)
    for (const line of stack) expect(line).toMatch(ISO_LINE)
  })
})

describe('docketship#4713: the agent log names a hub message it cannot parse, with the time', () => {
  it('writes one timed line naming invalid for a message that is not JSON, without the body', async () => {
    const agent = await running()
    agent.hub.sendRaw('secret-body not json')
    const reply = await agent.hub.waitFor((m) => m.kind === 'reply')
    expect(reply).toMatchObject({ requestId: 'unknown', ok: false, error: { code: 'invalid', message: 'message is not JSON' } })
    const lines = (): string[] => agent.out.filter((line) => line.includes('invalid'))
    await until(() => lines().length > 0)
    expect(lines()).toEqual([`${AT} agent: unparsed message (not JSON) replied error invalid (request unknown)`])
    expect(agent.out.join('\n')).not.toContain('secret-body')
  })

  it('writes one timed line naming invalid and the requestId for a message that fails HubToAgentSchema, without the body', async () => {
    const agent = await running()
    agent.hub.send({ v: 1, kind: 'secret-body', requestId: 'req-bad-1' })
    await agent.hub.waitFor((m) => m.kind === 'reply' && m.requestId === 'req-bad-1')
    const lines = (): string[] => agent.out.filter((line) => line.includes('invalid'))
    await until(() => lines().length > 0)
    expect(lines()).toEqual([`${AT} agent: unparsed message (fails the hub message schema) replied error invalid (request req-bad-1)`])
    expect(agent.out.join('\n')).not.toContain('secret-body')
  })

  it('keeps the log to one short line when the unparsed message has a requestId with line breaks or great length', async () => {
    const agent = await running()
    const requestId = `req-a\nforged line\r\u001b[2J${'x'.repeat(500)}`
    agent.hub.send({ v: 1, kind: 'nope', requestId })
    await agent.hub.waitFor((m) => m.kind === 'reply' && m.requestId === requestId)
    const lines = (): string[] => agent.out.filter((line) => line.includes('invalid'))
    await until(() => lines().length > 0)
    const logged = /\(request (.*)\)$/.exec(lines()[0] ?? '')?.[1] ?? ''
    expect(logged.startsWith('req-a forged line [2J')).toBe(true)
    expect(logged).toHaveLength(100)
    expect(lines()[0]).not.toMatch(/[\x00-\x1f\x7f]/)
  })
})
