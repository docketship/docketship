// docketship#2361: the real wiring behind the agent's `machine` command: the bridge's own readers and services over this machine's config, with T3's DevTools port, `defaults`, `tailscale` and the onboarding files.
// t3-live.ts loads it. Nothing here is copied from the bridge: each dep is the function the bridge's route calls.
import { randomUUID } from 'node:crypto'
import { freemem, loadavg } from 'node:os'
import { join } from 'node:path'
import type { Config } from '../../../src/config/config.js'
import { readHostAppearance } from '../../../src/host/host-appearance.js'
import { buildOnboardContext } from '../../../src/onboard/context.js'
import { createSetupService } from '../../../src/onboard/service.js'
import { PrefsStore } from '../../../src/state/prefs-store.js'
import { ports } from '../../../src/ports/index.js'
import { pickerPort, readTailnetAccess } from '../../../src/host/tailnet-access.js'
import { devtoolsFetchJson } from '../../../src/t3/devtools.js'
import { resolveProviders } from '../../../src/t3/provider-cache.js'
import { readT3Theme } from '../../../src/t3/read-theme.js'
import type { T3Client } from '../../../src/t3/client.js'
import { createThemeSetup, type ThemeSetup } from '../../../src/host/theme-setup.js'
import { CommandError } from './commands.js'
import { createMachineOps, type MachineOps } from './machine-ops.js'

const DEFAULT_DEVTOOLS_PORT = 9333
const TAILSCALE_TIMEOUT_MS = 5000

/** The URL the theme setup frame posts its report to: the hub the agent reports to, whose `/api/t3-theme-report` forwards it back to this machine. */
const themeReportUrl = (hub: string): string => `${hub.replace(/\/+$/, '')}/api/t3-theme-report`

/** docketship#5577: the theme setup of an agent with no T3. It launches a T3 thread, so each call fails `invalid`; the saved report is empty. */
const noT3ThemeSetup: Pick<ThemeSetup, 'start' | 'report' | 'css' | 'reportedAt'> = {
  start: () => Promise.reject(new CommandError('invalid', 'this agent runs no T3, so it cannot start the theme setup thread')),
  report: () => Promise.reject(new CommandError('invalid', 'this agent runs no T3, so it takes no theme report')),
  css: () => '',
  reportedAt: () => null,
}

/** `client` is T3's client; absent (docketship#5577: an agent started with `--harness claude-code`), the T3 theme reads answer null, the theme setup ops fail `invalid` and the probe reports T3 as `error`. */
export function realMachineOps(input: { config: Config; client?: T3Client | undefined; hub: string }): MachineOps {
  const { config, client } = input
  const env = ports().env
  const devtools = {
    port: Number(env.get('T3_DEVTOOLS_PORT') ?? DEFAULT_DEVTOOLS_PORT),
    fetchJson: (url: string) => devtoolsFetchJson(url),
    openSocket: (url: string) => new WebSocket(url),
    log: (message: string) => console.warn(message),
  }
  const themeSetup = client === undefined ? noT3ThemeSetup : createThemeSetup({
    t3: client,
    settings: config.default,
    providers: () => resolveProviders(config),
    newId: randomUUID,
    now: () => new Date().toISOString(),
    configPath: join(config.stateDir, 't3-theme.json'),
    reportUrl: themeReportUrl(input.hub),
  })
  return createMachineOps({
    readT3Theme: () => (client === undefined ? Promise.resolve(null) : readT3Theme(devtools)),
    hostAppearance: () => readHostAppearance(),
    tailnetAccess: () => readTailnetAccess({ run: async (args) => (await env.run('tailscale', args, { timeoutMs: TAILSCALE_TIMEOUT_MS })).stdout, bridgePort: pickerPort(input.hub, config.port), allowedHosts: config.allowedHosts }),
    themeSetup,
    probe: async () => {
      const load = loadavg()[0] ?? null
      const mb = (bytes: number): number => Math.round(bytes / 1_048_576)
      // T3's host-resource read is the probe's T3 check: it answers only while T3 does, and it names the memory T3 counts as available.
      const resources = await client?.hostResources?.().catch(() => undefined)
      return resources === undefined ? { t3: 'error', load, freeMemMb: mb(freemem()) } : { t3: 'ok', load, freeMemMb: mb(resources.availableMemoryBytes) }
    },
    setup: createSetupService({ ctx: buildOnboardContext({ config }), prefs: new PrefsStore(config.prefsPath, (message) => console.warn(message)) }),
  })
}
