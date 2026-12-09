// #2061: `docketship agent run --hub <url>` against a real hub (`startHubServer` over a memory store). The T3 side is the real reader over a fixture
// statev2.sqlite and the real command mapper over a fake T3 client; the hostname, token and socket are the CLI's own.
import { afterEach, describe, expect, it } from 'vitest'
import { agentCli, AGENT_USAGE, type AgentCliDeps } from '../../../packages/agent/src/cli.ts'
import { createT3Commands, createT3ThreadReader } from '../../../packages/agent/src/index.js'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createFixture, fakeClient, T1 } from './agent-fixture.js'

const TOKEN = 'agent-test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const startHub = async (port = 0, allowCommands = false): Promise<RunningHub> => {
  const hub = await startHubServer({ port, token: TOKEN, allowCommands, version: 'test', store: createMemoryStateStore(), repos: () => [], log: () => undefined })
  cleanups.push(() => hub.stop())
  return hub
}

function agentDeps(env: Record<string, string>) {
  const fx = createFixture()
  cleanups.push(() => fx.close())
  fx.thread('thr-a', T1)
  const { client, calls } = fakeClient()
  const out: string[] = []
  const err: string[] = []
  let stop: () => void = () => undefined
  const stopped = new Promise<void>((resolve) => {
    stop = resolve
  })
  const deps: AgentCliDeps = {
    env,
    hostname: () => 'alpha.local',
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    newId: () => 'generated-id',
    now: () => new Date('2026-10-09T12:00:00.000Z'),
    untilStopped: () => stopped,
    t3: async () => ({
      reader: createT3ThreadReader({ dbPath: fx.dbPath, now: () => new Date('2026-10-09T12:00:00.000Z'), warn: () => undefined }),
      commands: createT3Commands({ client, newId: () => 'generated-id', openThread: async () => undefined, environmentId: () => null }),
      environmentId: null,
    }),
    pollIntervalMs: 50,
  }
  return { deps, out, err, calls, stop: () => stop() }
}

const threadsOf = async (hub: RunningHub): Promise<Array<{ threadId: string; machineId: string }>> => {
  const body = (await (await fetch(`${hub.url}/api/threads`, { headers: auth })).json()) as { data: Array<{ threadId: string; machineId: string }> }
  return body.data
}

async function until(check: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

describe('agent run (#2061)', () => {
  it('reports its T3 threads to the hub under the injected hostname, with the bearer from DOCKETSHIP_HUB_TOKEN', async () => {
    const hub = await startHub()
    const run = agentDeps({ DOCKETSHIP_HUB_TOKEN: TOKEN })
    const exit = agentCli(['run', '--hub', hub.url], run.deps)
    cleanups.push(async () => {
      run.stop()
      await exit
    })
    await until(async () => (await threadsOf(hub)).length === 1)
    expect(await threadsOf(hub)).toMatchObject([{ threadId: 'thr-a', machineId: 'alpha.local' }])
    expect(run.out.join('\n')).not.toContain(TOKEN)
    run.stop()
    expect(await exit).toBe(0)
  })

  // docketship#3: a named write API token is the agent's credential; the shared token is the fallback and prints the deprecation line.
  const mintWriteToken = async (hub: RunningHub): Promise<string> => {
    const res = await fetch(`${hub.url}/api/api-tokens`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'alpha', scope: 'write' }) })
    return ((await res.json()) as { token: string }).token
  }

  it('authenticates with DOCKETSHIP_API_TOKEN alone and prints no deprecation line', async () => {
    const hub = await startHub(0, true)
    const apiToken = await mintWriteToken(hub)
    const run = agentDeps({ DOCKETSHIP_API_TOKEN: apiToken })
    const exit = agentCli(['run', '--hub', hub.url], run.deps)
    cleanups.push(async () => {
      run.stop()
      await exit
    })
    await until(async () => (await threadsOf(hub)).length === 1)
    expect(run.err.join('\n')).not.toContain('deprecated')
    expect(run.out.join('\n')).not.toContain(apiToken)
    run.stop()
    expect(await exit).toBe(0)
  })

  it('prefers DOCKETSHIP_API_TOKEN over DOCKETSHIP_HUB_TOKEN, so a wrong shared token does not matter', async () => {
    const hub = await startHub(0, true)
    const apiToken = await mintWriteToken(hub)
    const run = agentDeps({ DOCKETSHIP_API_TOKEN: apiToken, DOCKETSHIP_HUB_TOKEN: 'not-the-shared-token' })
    const exit = agentCli(['run', '--hub', hub.url], run.deps)
    cleanups.push(async () => {
      run.stop()
      await exit
    })
    await until(async () => (await threadsOf(hub)).length === 1)
    expect(run.err.join('\n')).not.toContain('deprecated')
  })

  it('falls back to DOCKETSHIP_HUB_TOKEN when DOCKETSHIP_API_TOKEN is unset, and prints the deprecation line once', async () => {
    const hub = await startHub()
    const run = agentDeps({ DOCKETSHIP_HUB_TOKEN: TOKEN })
    const exit = agentCli(['run', '--hub', hub.url], run.deps)
    cleanups.push(async () => {
      run.stop()
      await exit
    })
    await until(async () => (await threadsOf(hub)).length === 1)
    expect(run.err.filter((line) => line.includes('DOCKETSHIP_HUB_TOKEN is deprecated'))).toHaveLength(1)
  })

  it('reconnects when the hub goes away and comes back on the same port', async () => {
    const first = await startHub()
    const run = agentDeps({ DOCKETSHIP_HUB_TOKEN: TOKEN })
    const exit = agentCli(['run', '--hub', first.url], run.deps)
    cleanups.push(async () => {
      run.stop()
      await exit
    })
    await until(async () => (await threadsOf(first)).length === 1)
    await first.stop()
    const second = await startHub(first.port)
    await until(async () => (await threadsOf(second)).length === 1)
  })

  it('exits 2 naming the missing token, the missing --hub and --help usage', async () => {
    const noToken = agentDeps({})
    expect(await agentCli(['run', '--hub', 'http://h:1'], noToken.deps)).toBe(2)
    expect(noToken.err.join('\n')).toContain('DOCKETSHIP_API_TOKEN')
    const noHub = agentDeps({ DOCKETSHIP_HUB_TOKEN: TOKEN })
    expect(await agentCli(['run'], noHub.deps)).toBe(2)
    expect(noHub.err.join('\n')).toContain('--hub')
    const help = agentDeps({})
    expect(await agentCli(['run', '--help'], help.deps)).toBe(0)
    expect(help.out.join('\n')).toContain(AGENT_USAGE)
  })

  it('starts log rotation always and the sweeps only with --sweeps, and stops both when the agent stops (#2365)', async () => {
    const hub = await startHub()
    const events: string[] = []
    const wire = (run: ReturnType<typeof agentDeps>): void => {
      run.deps.sweeps = async () => {
        events.push('sweeps started')
        return { stop: () => void events.push('sweeps stopped') }
      }
      run.deps.rotateLogs = () => {
        events.push('rotation started')
        return { stop: () => void events.push('rotation stopped') }
      }
    }
    const plain = agentDeps({ DOCKETSHIP_HUB_TOKEN: TOKEN })
    wire(plain)
    const plainExit = agentCli(['run', '--hub', hub.url], plain.deps)
    await until(async () => events.length === 1)
    expect(events).toEqual(['rotation started'])
    plain.stop()
    expect(await plainExit).toBe(0)
    expect(events).toEqual(['rotation started', 'rotation stopped'])

    events.length = 0
    const flagged = agentDeps({ DOCKETSHIP_HUB_TOKEN: TOKEN })
    wire(flagged)
    const flaggedExit = agentCli(['run', '--hub', hub.url, '--sweeps'], flagged.deps)
    await until(async () => events.length === 2)
    expect([...events].sort()).toEqual(['rotation started', 'sweeps started'])
    flagged.stop()
    expect(await flaggedExit).toBe(0)
    expect(events.slice(2).sort()).toEqual(['rotation stopped', 'sweeps stopped'])
  })

  // docketship#4012: the agent's journey host holds scratch checkouts (the per-machine HTTP server's close removed them before #4012); the agent removes them when it stops, after it has stopped answering commands.
  it('closes the T3 side when it stops, after the link has stopped', async () => {
    const hub = await startHub()
    const run = agentDeps({ DOCKETSHIP_HUB_TOKEN: TOKEN })
    const closed: string[] = []
    const t3 = run.deps.t3
    run.deps.t3 = async (url) => ({ ...(await t3(url)), close: async () => void closed.push('t3 closed') })
    const exit = agentCli(['run', '--hub', hub.url], run.deps)
    await until(async () => (await threadsOf(hub)).length === 1)
    expect(closed).toEqual([])
    run.stop()
    expect(await exit).toBe(0)
    expect(closed).toEqual(['t3 closed'])
  })
})
