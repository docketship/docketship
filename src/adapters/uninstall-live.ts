// docketship#3306: the real effects behind `docketship uninstall`: the service files, `launchctl` and `systemctl`, `tailscale serve`, the skills and the data directories. The orchestrator (`src/onboard/uninstall.ts`) takes them as `UninstallDeps`.
import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { DEFAULT_CONFIG_DIR } from '../config/config.js'
import { servesLocalPort } from '../core/tailscale-serve.js'
import { withEnvFile } from '../config/env-file.js'
import type { HooksDeps } from '../hooks/install.js'
import type { ServiceFile, UninstallDeps } from '../onboard/uninstall.js'
import { errorMessage } from '../util/errors.js'
import { removeNoFollow } from './hooks-install-live.js'
import { fixedInstallRoot } from './fixed-install-live.js'
import { runProgram } from './process.js'

const COMMAND_TIMEOUT_MS = 30_000

interface UninstallLiveOptions {
  platform: NodeJS.Platform
  home: string
  uid: number
  hooks: HooksDeps
  /** The env file's `DOCKETSHIP_HUB_URL`, read by the caller from the config directory. */
  configDir?: string
  /** Runs a program; tests pass a recorder so no `launchctl`, `systemctl` or `tailscale` runs. */
  run?(file: string, args: string[]): Promise<string>
  out(line: string): void
  err(line: string): void
  interactive?: boolean
  confirm?(question: string): Promise<boolean>
}

async function askOnTerminal(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim())
  } finally {
    rl.close()
  }
}

export function realUninstallDeps(options: UninstallLiveOptions): UninstallDeps {
  const { home, platform, uid } = options
  const configDir = options.configDir ?? DEFAULT_CONFIG_DIR
  const run = options.run ?? (async (file, args) => (await runProgram(file, args, { timeoutMs: COMMAND_TIMEOUT_MS })).stdout)
  const launchDir = join(home, 'Library', 'LaunchAgents')
  const unitDir = join(home, '.config', 'systemd', 'user')
  const listed = (dir: string, pattern: RegExp): ServiceFile[] => {
    try {
      return readdirSync(dir)
        .filter((name) => pattern.test(name))
        .sort()
        .map((name) => ({ name: platform === 'darwin' ? name.replace(/\.plist$/, '') : name, path: join(dir, name) }))
    } catch {
      return []
    }
  }
  return {
    platform,
    home,
    hooks: options.hooks,
    skillsManifestPath: join(home, '.local', 'state', 'docketship', 'skills-install.json'),
    serviceFiles: () => (platform === 'darwin' ? listed(launchDir, /^com\.docketship\..+\.plist$/) : listed(unitDir, /^docketship-.+\.service$/)),
    stopService: async (file) => {
      try {
        if (platform === 'darwin') await run('launchctl', ['bootout', `gui/${uid}`, file.path])
        else await run('systemctl', ['--user', 'disable', '--now', file.name])
      } catch {
        // A job that is not loaded makes `bootout` and `disable` fail, as in the install plans' `ignoreFailure`; the file goes either way.
      }
    },
    reloadServices: async () => {
      try {
        await run('systemctl', ['--user', 'daemon-reload'])
      } catch {
        // The units are gone from disk; a failed reload leaves nothing to undo.
      }
    },
    pathExists: (path) => {
      try {
        lstatSync(path)
        return true
      } catch {
        return false
      }
    },
    removePath: (path) => removeNoFollow(path, { recursive: true }),
    hubPort: () => {
      const url = withEnvFile({}, join(configDir, 'env')).DOCKETSHIP_HUB_URL
      const port = url === undefined ? NaN : Number(/:(\d+)(\/|$)/.exec(url)?.[1])
      return Number.isInteger(port) ? port : undefined
    },
    tailscaleServes: async (port) => {
      try {
        return servesLocalPort(await run('tailscale', ['serve', 'status', '--json']), port)
      } catch {
        return false
      }
    },
    tailscaleUnserve: async (port) => {
      try {
        await run('tailscale', ['serve', `--https=${port}`, 'off'])
        return { ok: true }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
    },
    configDir,
    stateDir: join(home, '.local', 'state', 'docketship'),
    logsDir: platform === 'darwin' ? join(home, 'Library', 'Logs', 'docketship') : undefined,
    installDir: fixedInstallRoot(home),
    interactive: options.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true),
    confirm: options.confirm ?? askOnTerminal,
    out: options.out,
    err: options.err,
  }
}
