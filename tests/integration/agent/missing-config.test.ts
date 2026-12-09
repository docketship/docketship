// docketship#5222: an agent on a machine with no ~/.config/docketship/config.json (a join before #5222 wrote none) logs one line naming the file and
// still reports to the hub, so the machine shows in the hub's machine list. The config reader and registry source are the agent's real ones under a
// temp HOME; the T3 side is the fixture reader and a fake client, as in run.test.ts.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentCliDeps } from '../../../packages/agent/src/cli.ts'
import { createT3Commands, createT3ThreadReader } from '../../../packages/agent/src/index.js'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createFixture, fakeClient, T1 } from './agent-fixture.js'

const TOKEN = 'agent-test-token'
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.unstubAllEnvs()
})

async function until(check: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

const machinesOf = async (hub: RunningHub): Promise<Array<{ id: string; connected: boolean }>> =>
  ((await (await fetch(`${hub.url}/api/setup-page`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()) as { machines: Array<{ id: string; connected: boolean }> }).machines

describe('agent run with no config.json', () => {
  it('logs one line naming the file and keeps its hub link up, so the machine shows in the hub machine list', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agent-no-config-'))
    cleanups.push(() => rmSync(home, { recursive: true, force: true }))
    vi.stubEnv('HOME', home)
    vi.resetModules()
    const { agentCli } = await import('../../../packages/agent/src/cli.ts')
    const { agentConfig } = await import('../../../packages/agent/src/agent-config.js')
    const { realSync } = await import('../../../packages/agent/src/sync-live.js')
    const configPath = join(home, '.config', 'docketship', 'config.json')

    const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: createMemoryStateStore(), repos: () => [], log: () => undefined })
    cleanups.push(() => hub.stop())
    const fx = createFixture()
    cleanups.push(() => fx.close())
    fx.thread('thr-a', T1)
    const { client } = fakeClient()
    const lines: string[] = []
    const config = agentConfig((line) => lines.push(line))
    let stop: () => void = () => undefined
    const stopped = new Promise<void>((resolve) => {
      stop = resolve
    })
    const deps: AgentCliDeps = {
      env: { DOCKETSHIP_HUB_TOKEN: TOKEN },
      hostname: () => 'fresh.local',
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
      newId: () => 'generated-id',
      now: () => new Date('2026-12-02T12:00:00.000Z'),
      untilStopped: () => stopped,
      // realT3 reads the config for the registry and archive setting; this stand-in reads it the same way.
      t3: async () => {
        config()
        return {
          reader: createT3ThreadReader({ dbPath: fx.dbPath, now: () => new Date('2026-12-02T12:00:00.000Z'), warn: () => undefined }),
          commands: createT3Commands({ client, newId: () => 'generated-id', openThread: async () => undefined, environmentId: () => null }),
          environmentId: null,
        }
      },
      sync: async () => realSync(config),
      pollIntervalMs: 50,
    }
    const exit = agentCli(['run', '--hub', hub.url], deps)
    cleanups.push(async () => {
      stop()
      await exit
    })
    await until(async () => (await machinesOf(hub)).some((m) => m.id === 'fresh.local' && m.connected))
    expect(lines.filter((line) => line.includes(configPath))).toHaveLength(1)
    stop()
    expect(await exit).toBe(0)
  })
})
