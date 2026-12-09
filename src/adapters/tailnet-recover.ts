// docketship#2386: the real ports behind `docketship tailnet recover`. The only place the command touches `tailscale`, `pgrep`, `open`, a process, the network and the log file.
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DEFAULT_STATE_DIR } from '../config/config.js'
import type { TailnetRecoverPorts } from '../core/tailnet-recover.ts'
import { runProgram, runProgramSync } from './process.ts'

const TAILSCALE_TIMEOUT_MS = 15_000
const TAILSCALE_UP_TIMEOUT_MS = 30_000
const PROBE_TIMEOUT_MS = 5_000

const recoverLogPath = join(DEFAULT_STATE_DIR, 'tailnet-recover.log')

export function nodeTailnetRecoverPorts(): TailnetRecoverPorts {
  return {
    async tailscale(args) {
      const timeoutMs = args[0] === 'up' ? TAILSCALE_UP_TIMEOUT_MS : TAILSCALE_TIMEOUT_MS
      return (await runProgram('tailscale', args, { timeoutMs })).stdout
    },
    async probeHealth(url) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
        await response.body?.cancel()
        return response.status
      } catch {
        return null
      }
    },
    async appPid() {
      try {
        // `-x` matches the exact process name "Tailscale" (the app), not the network extension or a command line that mentions it.
        const pids = (await runProgram('pgrep', ['-x', 'Tailscale'], { timeoutMs: 5_000 })).stdout.split('\n').filter((line) => /^\d+$/.test(line.trim()))
        return pids.length === 1 ? Number(pids[0]) : null
      } catch {
        return null
      }
    },
    async killPid(pid) {
      process.kill(pid, 'SIGTERM')
    },
    async openApp() {
      await runProgram('open', ['-a', 'Tailscale'], { timeoutMs: 10_000 })
    },
    async runServeSync() {
      // Loaded on the call: the module's launchd entry guard compares its own url with argv[1], so importing it runs nothing.
      const { sync, defaultConfigPath, defaultStatePath } = await import('../../launchd/tailnet-serve.ts')
      sync({ run: (cmd, args) => runProgramSync(cmd, args, { timeoutMs: TAILSCALE_TIMEOUT_MS }).stdout, configPath: defaultConfigPath(), statePath: defaultStatePath() })
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => new Date(),
    async appendLog(line) {
      await mkdir(dirname(recoverLogPath), { recursive: true })
      await appendFile(recoverLogPath, `${line}\n`, 'utf8')
    },
  }
}
