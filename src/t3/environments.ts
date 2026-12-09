import type { Config } from '../config/config.js'
import { createT3Client, type T3Client } from './client.js'

/** ENV-1 (#741): the id of the bridge's own environment, the one `t3Url` names. */
export const LOCAL_ENVIRONMENT_ID = 'local'

/** #896, #1510: the remote T3 environment a launch ran on (its args' `overrides.environmentId`); undefined for a launch with no such id and for a local one. */
export function environmentIdOfArgs(args: unknown): string | undefined {
  const overrides = typeof args === 'object' && args !== null && 'overrides' in args ? args.overrides : undefined
  const id = typeof overrides === 'object' && overrides !== null && 'environmentId' in overrides ? overrides.environmentId : undefined
  return typeof id === 'string' && id !== LOCAL_ENVIRONMENT_ID ? id : undefined
}
/** ENV-4 (#744): the label the page shows for the bridge's own environment. */
export const LOCAL_ENVIRONMENT_LABEL = 'This machine'

export interface ResolvedEnvironment {
  id: string
  label: string
  t3Url: string
  /** The local environment only: resolves this machine's T3 URL on each request (`readLocalT3Origin`), so a T3 restart on another port needs no bridge restart. */
  liveUrl?: () => string
  token: string
  /** #772: bridge instance id to this machine's instance id (`environments[].instanceMap`). */
  instanceMap?: Record<string, string>
}

export interface EnvironmentClient {
  id: string
  label: string
  t3Url: string
  client: T3Client
  /** #772: bridge instance id to this machine's instance id. */
  instanceMap?: Record<string, string>
}

/**
 * ENV-1 (#741): `[local, ...remote]`. A remote entry whose `tokenEnv` variable is unset or empty is left out, with one `warn` line naming its id and the variable.
 */
export function resolveEnvironments(config: Config, env: NodeJS.ProcessEnv, localToken: string, warn: (message: string) => void, localOrigin?: () => string | undefined): ResolvedEnvironment[] {
  const liveUrl = localOrigin === undefined ? undefined : (): string => localOrigin() ?? config.t3Url
  const resolved: ResolvedEnvironment[] = [{ id: LOCAL_ENVIRONMENT_ID, label: config.localLabel ?? LOCAL_ENVIRONMENT_LABEL, t3Url: liveUrl?.() ?? config.t3Url, ...(liveUrl === undefined ? {} : { liveUrl }), token: localToken }]
  for (const entry of config.environments ?? []) {
    const token = env[entry.tokenEnv]
    if (token === undefined || token === '') {
      warn(`environment ${entry.id} is skipped: ${entry.tokenEnv} is unset or empty`)
      continue
    }
    resolved.push({ id: entry.id, label: entry.label, t3Url: entry.t3Url, token, ...(entry.instanceMap === undefined ? {} : { instanceMap: entry.instanceMap }) })
  }
  return resolved
}

/** ENV-1 (#741): one T3 client per resolved environment, each with its own base URL and token. */
export function createEnvironmentClients(
  resolved: readonly ResolvedEnvironment[],
  factory: (opts: { baseUrl: string; liveBaseUrl?: () => string; token: string }) => T3Client = createT3Client,
): EnvironmentClient[] {
  return resolved.map((e) => ({ id: e.id, label: e.label, t3Url: e.t3Url, client: factory({ baseUrl: e.t3Url, ...(e.liveUrl === undefined ? {} : { liveBaseUrl: e.liveUrl }), token: e.token }), ...(e.instanceMap === undefined ? {} : { instanceMap: e.instanceMap }) }))
}
