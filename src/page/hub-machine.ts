// docketship#2361: the setup page, the Settings page and the theme reads call the hub when it serves the page, or when the bridge named a hub in the shell. The hub answers each from the agent on the machine:
// `GET /api/setup` and its `apply-*` verbs, `GET /api/machine/{t3-theme,host-appearance,tailnet-access,theme-setup}` and `POST /api/machine:sync-theme`. Each answer has the bridge route's body shape.
import type { TailnetAccess } from '../host/tailnet-access.js'
import { bearerHeaders, readHubConfig, type HubConfig } from './hub-reads.js'
import { failureText } from './hub-writes.js'
import type { ThreadResult } from './page-state.js'
import { failedText, fetchThroughRestart } from './retry-after.js'
import type { SetupApi } from './setup-types.js'

export interface HubMachine {
  t3Theme(): Promise<string | null>
  hostAppearance(): Promise<'light' | 'dark' | null>
  tailnetAccess(): Promise<TailnetAccess>
  themeReportedAt(): Promise<string | null>
  syncTheme(): Promise<ThreadResult>
  setup: SetupApi
}

function createHubMachine(config: HubConfig): HubMachine {
  const base = config.url.replace(/\/+$/, '')
  async function call(path: string, method: string, body?: unknown): Promise<unknown> {
    const url = `${base}${path}`
    const res = await fetchThroughRestart(url, {
      method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...bearerHeaders(config) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const answer: unknown = await res.json().catch(() => null)
    if (!res.ok) throw new Error(failureText(answer) ?? failedText(`${method} ${url}`, res))
    return answer
  }
  const field = (answer: unknown, name: string): unknown => (typeof answer === 'object' && answer !== null && name in answer ? (answer as Record<string, unknown>)[name] : null)
  return {
    t3Theme: async () => {
      const theme = field(await call('/api/machine/t3-theme', 'GET'), 'theme')
      return typeof theme === 'string' ? theme : null
    },
    hostAppearance: async () => {
      const appearance = field(await call('/api/machine/host-appearance', 'GET'), 'appearance')
      return appearance === 'light' || appearance === 'dark' ? appearance : null
    },
    tailnetAccess: async () => (await call('/api/machine/tailnet-access', 'GET')) as TailnetAccess,
    themeReportedAt: async () => {
      const at = field(await call('/api/machine/theme-setup', 'GET'), 'reportedAt')
      return typeof at === 'string' ? at : null
    },
    syncTheme: async () => (await call('/api/machine:sync-theme', 'POST', {})) as ThreadResult,
    setup: {
      load: async () => (await call('/api/setup', 'GET')) as Awaited<ReturnType<SetupApi['load']>>,
      applyRepos: async (repos) => void (await call('/api/setup:apply-repos', 'POST', { repos })),
      applyRepoSetup: async (rows) => (await call('/api/setup:apply-repo-setup', 'POST', { rows })) as Awaited<ReturnType<SetupApi['applyRepoSetup']>>,
      declineApp: async (repo) => void (await call('/api/setup:record-choice', 'POST', { declinedApp: repo })),
      untrack: async (repo) => void (await call('/api/setup:record-choice', 'POST', { untracked: repo })),
      signIn: async () => (await call('/api/setup:sign-in', 'POST', {})) as Awaited<ReturnType<SetupApi['signIn']>>,
      openFirstView: async () => (await call('/api/setup:apply-first-view', 'POST', {})) as Awaited<ReturnType<SetupApi['openFirstView']>>,
    },
  }
}

/** The hub the page's shell names, as a machine client; null when the shell names none (the page then asks its own bridge). Read on first use and kept. */
let held: { config: HubConfig; machine: HubMachine } | undefined
export function hubMachine(): HubMachine | null {
  const config = typeof document === 'undefined' ? null : readHubConfig(document)
  if (config === null) return null
  if (held?.config.url === config.url && held.config.token === config.token) return held.machine
  held = { config, machine: createHubMachine(config) }
  return held.machine
}
