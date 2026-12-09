import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { Config, ProviderInstance } from '../config/config.js'

import { errorMessage } from '../util/errors.js'
type ProviderModel = ProviderInstance['models'][number]

/** T3 writes one file per provider instance here (`<instanceId>.json`). */
const DEFAULT_T3_CACHE_DIR = join(homedir(), '.t3', 'caches')

// Real fixture: ~/.t3/caches/claudeAgent.json. Only the fields the picker
// needs are validated; `.loose()` lets T3 add fields (model capabilities,
// aliases, etc.) without this schema breaking.
// #804: `capabilities.optionDescriptors[]` holds the model's select options; the one labelled "Reasoning" gives the levels. Its shape is read leniently:
// a descriptor that does not parse is no reasoning, never a skipped file.
const CacheModelSchema = z.looseObject({ slug: z.string().min(1), name: z.string().min(1), capabilities: z.unknown().optional() })
const ReasoningDescriptorSchema = z.looseObject({
  id: z.string().min(1),
  label: z.string(),
  type: z.literal('select'),
  options: z.array(z.looseObject({ id: z.string().min(1), label: z.string().min(1), isDefault: z.boolean().optional() })),
})
const CapabilitiesSchema = z.looseObject({ optionDescriptors: z.array(z.unknown()) })

function reasoningOf(capabilities: unknown): ProviderModel['reasoning'] {
  const caps = CapabilitiesSchema.safeParse(capabilities)
  if (!caps.success) return undefined
  for (const raw of caps.data.optionDescriptors) {
    const d = ReasoningDescriptorSchema.safeParse(raw)
    if (!d.success || d.data.label !== 'Reasoning') continue
    const defaultLevel = d.data.options.find((o) => o.isDefault === true)?.id
    return { optionId: d.data.id, levels: d.data.options.map((o) => ({ id: o.id, label: o.label })), ...(defaultLevel === undefined ? {} : { defaultLevel }) }
  }
  return undefined
}
const CacheFileSchema = z.looseObject({
  instanceId: z.string().min(1),
  displayName: z.string().min(1),
  enabled: z.boolean(),
  status: z.string(),
  auth: z.looseObject({ email: z.string().min(1).optional() }).optional(),
  models: z.array(CacheModelSchema),
})

/**
 * Reads T3's per-instance provider cache files from `dir` (default
 * `~/.t3/caches`). Keeps only an instance that is `enabled` and
 * `status === 'ready'` with at least one model; an unreadable or malformed
 * file is skipped with a `console.warn` naming it, rather than failing the
 * whole read. A missing directory reads as no instances.
 */
export function readProviderCache(dir: string = DEFAULT_T3_CACHE_DIR): ProviderInstance[] {
  let entries: string[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }

  const instances: ProviderInstance[] = []
  for (const name of entries) {
    const file = join(dir, name)
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      console.warn(`skipping unreadable provider cache file ${file}: ${errorMessage(error)}`)
      continue
    }
    const cache = CacheFileSchema.safeParse(parsed)
    if (!cache.success) {
      console.warn(`skipping malformed provider cache file ${file}: ${z.prettifyError(cache.error)}`)
      continue
    }
    if (!cache.data.enabled || cache.data.status !== 'ready' || cache.data.models.length === 0) continue
    instances.push({
      instanceId: cache.data.instanceId,
      label: cache.data.displayName,
      models: cache.data.models.map((m) => {
        const reasoning = reasoningOf(m.capabilities)
        return { model: m.slug, label: m.name, ...(reasoning === undefined ? {} : { reasoning }) }
      }),
    })
  }
  return instances
}

/**
 * The provider catalog a start request validates against and the page
 * offers: T3's live cache when it has any ready instance, else the bridge
 * config's static `providers` array (the owner, 2026-09-25).
 */
export function resolveProviders(config: Pick<Config, 'providers' | 't3CacheDir'>): ProviderInstance[] {
  const cached = readProviderCache(config.t3CacheDir ?? DEFAULT_T3_CACHE_DIR)
  return cached.length > 0 ? cached : config.providers
}

const T3SettingsSchema = z.looseObject({ providerInstances: z.record(z.string(), z.unknown()) })
const InstanceHomePathSchema = z.looseObject({ config: z.looseObject({ homePath: z.string().nullish() }).nullish() })
const ClaudeLoginSchema = z.looseObject({ oauthAccount: z.looseObject({ emailAddress: z.string().min(1) }) })
const ClaudeOrgSchema = z.looseObject({ oauthAccount: z.looseObject({ organizationUuid: z.string().min(1) }) })

function instanceHomePath(entry: unknown): string | undefined {
  const parsed = InstanceHomePathSchema.safeParse(entry)
  const homePath = parsed.success ? parsed.data.config?.homePath : undefined
  return typeof homePath === 'string' && homePath.length > 0 ? homePath : undefined
}

/** Parsed JSON at `path`, or undefined when the file is missing or not JSON. */
function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

function expandHomePath(homePath: string, home: string): string {
  return homePath === '~' || homePath.startsWith('~/') ? join(home, homePath.slice(1)) : homePath
}

/**
 * docketship#4123: the login email of `instanceId` from T3's `settings.json` (`providerInstances.<id>.config.homePath`, a leading `~` expanded
 * against `home`) and that home's `.claude.json` (`oauthAccount.emailAddress`). claude-swap's session mode gives each account its own home.
 */
function homePathEmail(settings: z.infer<typeof T3SettingsSchema> | undefined, instanceId: string, home: string): string | undefined {
  const homePath = instanceHomePath(settings?.providerInstances[instanceId])
  if (homePath === undefined) return undefined
  const login = ClaudeLoginSchema.safeParse(readJson(join(expandHomePath(homePath, home), '.claude.json')))
  return login.success ? login.data.oauthAccount.emailAddress : undefined
}

/**
 * Maps each T3 provider instance in `settings.json` whose `homePath/.claude.json` carries `oauthAccount.organizationUuid` to that UUID.
 * Used by the agent's usage collector when T3's `server.getConfig` omits `auth.workspaceId`, preserving stable hub account keys across restarts.
 */
export function readInstanceWorkspaces(options: { settingsPath?: string; home?: string } = {}): Record<string, string> {
  const home = options.home ?? homedir()
  const settingsPath = options.settingsPath ?? join(dirname(DEFAULT_T3_CACHE_DIR), 'userdata', 'settings.json')
  const parsed = T3SettingsSchema.safeParse(readJson(settingsPath))
  if (!parsed.success) return {}
  const out: Record<string, string> = {}
  for (const [instanceId, entry] of Object.entries(parsed.data.providerInstances)) {
    const homePath = instanceHomePath(entry)
    if (homePath === undefined) continue
    const org = ClaudeOrgSchema.safeParse(readJson(join(expandHomePath(homePath, home), '.claude.json')))
    if (org.success) out[instanceId] = org.data.oauthAccount.organizationUuid
  }
  return out
}

/**
 * #808: the claude-swap account behind each T3 instance, as lower-cased email -> instance id. Only an enabled, ready instance appears. Its email
 * is the cache file's `auth.email` when present; T3 stopped writing that (#3784), so otherwise the login in the instance's `homePath`, read
 * through T3's `settings.json` (default: `userdata/settings.json` beside the cache directory). A missing directory reads as no accounts.
 */
export function readInstanceAccounts(dir: string = DEFAULT_T3_CACHE_DIR, options: { settingsPath?: string; home?: string } = {}): Record<string, string> {
  const accounts: Record<string, string> = {}
  let entries: string[]
  try {
    entries = readdirSync(dir).filter((name) => name.endsWith('.json')).sort()
  } catch {
    return accounts
  }
  const parsed = T3SettingsSchema.safeParse(readJson(options.settingsPath ?? join(dirname(dir), 'userdata', 'settings.json')))
  const settings = parsed.success ? parsed.data : undefined
  const home = options.home ?? homedir()
  for (const name of entries) {
    try {
      const cache = CacheFileSchema.safeParse(JSON.parse(readFileSync(join(dir, name), 'utf8')))
      if (!cache.success || !cache.data.enabled || cache.data.status !== 'ready') continue
      const email = cache.data.auth?.email ?? homePathEmail(settings, cache.data.instanceId, home)
      if (email !== undefined) accounts[email.toLowerCase()] = cache.data.instanceId
    } catch {
      continue
    }
  }
  return accounts
}
