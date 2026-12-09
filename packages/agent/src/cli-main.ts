import { randomUUID } from 'node:crypto'
import { cpus, hostname, loadavg } from 'node:os'
import { withEnvFile } from '../../../src/config/env-file.js'
import { agentConfig } from './agent-config.js'
import { startLogRotation } from '../../../src/adapters/log-rotation.js'
import { cpuTicksOf, createCpuBusySampler } from './cpu-busy.js'
import { agentCli, type AgentCliDeps } from './cli.js'
import { realCliPath } from './cli-path.js'
import { stampStderr } from './stamp-stderr.js'
import { realTailnetAddresses } from './tailnet-addresses.js'

const PARENT_POLL_MS = 500

const untilStopped = (): Promise<void> =>
  new Promise<void>((resolve) => {
    const parent = process.ppid
    const timer = setInterval(() => {
      if (process.ppid !== parent) stop()
    }, PARENT_POLL_MS)
    const stop = (): void => {
      clearInterval(timer)
      resolve()
    }
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
  })

/** The real environment (the process environment plus ~/.config/docketship/env), hostname, clock and signals: the one place the agent CLI reads them. */
const realDeps = (): AgentCliDeps => {
  const env = withEnvFile(process.env)
  // docketship#5222: one reader for every part of the agent, so a missing config.json logs one line and the hub link still comes up.
  const config = agentConfig((line) => console.warn(line))
  return {
    env,
    hostname,
    loadOne: () => loadavg()[0] ?? 0,
    cpuBusy: createCpuBusySampler(() => cpuTicksOf(cpus()), Date.now),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    newId: randomUUID,
    now: () => new Date(),
    untilStopped,
    t3: async (hub, options) => (await import('./t3-live.js')).realT3(env, hub, config, options),
    rotateLogs: () => startLogRotation({ name: 'agent' }),
    sweeps: async () => (await import('./sweeps-live.js')).realSweeps(config),
    sync: async () => (await import('./sync-live.js')).realSync(config),
    tailnetAddresses: realTailnetAddresses,
    cliPath: realCliPath,
    sampling: async () => (await import('./sampling-live.js')).realSampling(config),
  }
}

/** The `docketship agent` entry. #4626: each stderr line it writes starts with the ISO time. */
export const agentMain = async (argv: string[]): Promise<number> => {
  const unstamp = stampStderr(process.stderr, () => new Date())
  try {
    return await agentCli(argv, realDeps())
  } finally {
    unstamp()
  }
}
