// The prefs a hook can see. A bridge keeps prefs in the shared store when it is hub-backed
// (src/state/shared-prefs.ts), and the local file only seeds it, so a switch saved in Settings may live
// nowhere on disk. The hook reads the local file first, then asks the machine's bridge for `GET /api/me/prefs`.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_CONFIG_DIR } from '../config/config.js'
import { GH_APP_WRITE_KEY } from '../util/pref-keys.js'
import { ports, type Fetch } from '../ports/index.js'

const readJson = (path: string): Record<string, unknown> | undefined => {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

const stringEntries = (value: Record<string, unknown> | undefined): Record<string, string> =>
  Object.fromEntries(Object.entries(value ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))

export interface HookPrefsSeams {
  /** The bridge's config file; a missing one falls back to the default dir. */
  configPath?: string
  fetch?: Fetch
  /** How long the bridge read may take. Default 250 ms: a hook holds up a shell command. */
  timeoutMs?: number
}

/**
 * The prefs map, local file first. The bridge is asked only when the file holds no `hooks:gh-app-write`
 * value, so a disabled switch saved to the shared store still reaches the hook. Any failure reads as the
 * local map, which leaves the hook at its default.
 */
export async function readHookPrefs(seams: HookPrefsSeams = {}): Promise<Record<string, string>> {
  const configPath = seams.configPath ?? join(DEFAULT_CONFIG_DIR, 'config.json')
  const config = readJson(configPath) ?? {}
  const prefsPath = typeof config.prefsPath === 'string' && config.prefsPath !== '' ? config.prefsPath : join(DEFAULT_CONFIG_DIR, 'prefs.json')
  const local = stringEntries(readJson(prefsPath))
  if (local[GH_APP_WRITE_KEY] !== undefined) return local
  const port = typeof config.port === 'number' && Number.isInteger(config.port) && config.port > 0 ? config.port : 8977
  try {
    const answer = await (seams.fetch ?? ports().github.fetch)(`http://127.0.0.1:${port}/api/me/prefs`, { signal: AbortSignal.timeout(seams.timeoutMs ?? 250) })
    if (!answer.ok) return local
    const body = (await answer.json()) as unknown
    return { ...local, ...stringEntries(typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : undefined) }
  } catch {
    return local
  }
}
