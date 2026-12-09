import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_CONFIG_DIR } from './config.js'

/** #1087: where the bridge reads variables its process environment lacks (`launchd/install-bridge.sh` writes the same file). */
const DEFAULT_ENV_FILE = join(DEFAULT_CONFIG_DIR, 'env')

/** Reads `DOCKETSHIP_<suffix>`; an empty value counts as unset. */
export function readEnv(env: Record<string, string | undefined>, suffix: string): string | undefined {
  const value = env[`DOCKETSHIP_${suffix}`]
  return value === '' ? undefined : value
}

const LINE = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/

/** `KEY=VALUE` lines of `path`; blank lines, `#` comments and lines that are not assignments are skipped, and one pair of surrounding quotes is removed. A missing or unreadable file reads as empty. */
function readEnvFile(path: string): Record<string, string> {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return {}
  }
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    if (line.trimStart().startsWith('#')) continue
    const match = LINE.exec(line)
    if (match === null) continue
    const value = match[2] ?? ''
    out[match[1] ?? ''] = /^(["']).*\1$/.test(value) && value.length >= 2 ? value.slice(1, -1) : value
  }
  return out
}

/** #3300: the line a CLI prints when it sends the shared `DOCKETSHIP_HUB_TOKEN`. The shared token stops working one minor version after named API tokens ship. */
export const SHARED_TOKEN_DEPRECATION =
  'DOCKETSHIP_HUB_TOKEN is deprecated: run `docketship setup` on the hub machine (or `docketship join <code>` on another) to mint a named API token into DOCKETSHIP_API_TOKEN in ~/.config/docketship/env (the shared token stops working one minor version after named tokens ship)'

/** Which variable supplied the token: a named API token, or the shared hub token that is going away. */
type HubTokenSource = 'api-token' | 'shared-token'

/** #2113: the hub's URL and bearer token, from `env` first and `envFile` after it; null unless both are set and non-empty. #3300: `DOCKETSHIP_API_TOKEN` wins over the shared `DOCKETSHIP_HUB_TOKEN`, and `source` says which one was read. */
export function hubSettings(env: NodeJS.ProcessEnv, envFile: string): { url: string; token: string; source: HubTokenSource } | null {
  const merged = withEnvFile(env, envFile)
  const url = readEnv(merged, 'HUB_URL')
  const named = readEnv(merged, 'API_TOKEN')
  const token = named ?? readEnv(merged, 'HUB_TOKEN')
  return url === undefined || token === undefined ? null : { url, token, source: named === undefined ? 'shared-token' : 'api-token' }
}

/** `env` plus the file's variables; a variable already set to a non-empty value in `env` wins. */
export function withEnvFile(env: NodeJS.ProcessEnv, path: string = DEFAULT_ENV_FILE): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...env }
  for (const [key, value] of Object.entries(readEnvFile(path))) {
    if (merged[key] === undefined || merged[key] === '') merged[key] = value
  }
  return merged
}

/** docketship#2233: where a CLI that writes to the hub finds it: the injected target, else `DOCKETSHIP_HUB_URL` and `DOCKETSHIP_HUB_TOKEN` from `env` and the env file; null when neither names both. */
export interface HubTargetSource {
  hub?: { url: string; token: string }
  env?: NodeJS.ProcessEnv
  envFile?: string
  /** Where the deprecation line for the shared token goes. A CLI's `io` carries it; a hook passes none and stays quiet. */
  err?(text: string): void
}

export function hubTargetOf(source: HubTargetSource, processEnv: () => NodeJS.ProcessEnv): { url: string; token: string } | null {
  if (source.hub !== undefined) return source.hub
  const found = hubSettings(source.env ?? processEnv(), source.envFile ?? DEFAULT_ENV_FILE)
  if (found === null) return null
  if (found.source === 'shared-token') source.err?.(`${SHARED_TOKEN_DEPRECATION}\n`)
  return { url: found.url, token: found.token }
}
