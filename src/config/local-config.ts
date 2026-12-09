import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { Config } from './config.js'
import { readJson, writeJson } from '../state/json-file.js'
import { SavedViewSchema, type SavedView } from './saved-view.js'

const LocalProjectSchema = z
  .object({
    dir: z.string().min(1),
    parent: z.string().min(1),
    cap: z.number(),
    loop: z.boolean(),
    args: z.array(z.string()),
  })
  .partial()
  .strict()

/** ENV-3 (#743): what this machine knows about one remote T3 environment: each repo's checkout path on that machine. */
const LocalEnvironmentSchema = z.object({ projects: z.record(z.string(), z.object({ dir: z.string().min(1) }).strict()).default({}) }).strict()

/** CONFIG-3 (#38): `~/.config/docketship/local.json`. One machine, one person; never synced. */
const LocalConfigSchema = z
  .object({ projects: z.record(z.string(), LocalProjectSchema).default({}), views: z.array(SavedViewSchema).default([]), environments: z.record(z.string(), LocalEnvironmentSchema).optional() })
  .strict()
export type LocalConfig = z.infer<typeof LocalConfigSchema>

export const EMPTY_LOCAL_CONFIG: LocalConfig = { projects: {}, views: [] }

/** A missing file reads as an empty config: a fresh machine has no personal settings. */
export function loadLocalConfig(path: string): LocalConfig {
  if (!existsSync(path)) return EMPTY_LOCAL_CONFIG
  return readJson(path, LocalConfigSchema, 'local config')
}

/** VIEWS-2 (#40): rewrites `local.json` with `views` replaced and every other key kept. */
export function saveLocalViews(path: string, views: SavedView[]): void {
  writeJson(path, { ...loadLocalConfig(path), views })
}

/** What turns a registry entry into a checkout dir: this machine's local config and the directory of the bridge's own clones. */
export interface RegistryLayout {
  local: LocalConfig
  clonesDir: string
}

/** Reads `local.json` fresh, so an edit applies on the next registry read. Undefined when the config sets no `localConfigPath`. */
export function layoutFor(config: Pick<Config, 'localConfigPath' | 'stateDir'>): RegistryLayout | undefined {
  if (config.localConfigPath === undefined) return undefined
  return { local: loadLocalConfig(config.localConfigPath), clonesDir: join(config.stateDir, 'clones') }
}

export interface ResolvedCheckout {
  dir: string
  /** True when no local checkout exists and the bridge's own clone at `dir` stands in. */
  bridgeClone: boolean
  /** The dir the local config or the entry named when it does not exist on this machine. */
  configuredDir?: string
}

function expandHome(path: string): string {
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

/** A directory name for a registry project name that cannot leave `clonesDir`. */
export function checkoutDirName(name: string): string {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_')
  return safe === '' ? '_' : safe
}

/**
 * The checkout dir for a repo: `local.json`'s `dir`, else the registry entry's own `dir`, when that directory exists.
 * Otherwise the repo has no local checkout and the bridge clones it under `clonesDir`.
 */
export function resolveCheckout(layout: RegistryLayout, name: string, entryDir?: string): ResolvedCheckout {
  const configured = layout.local.projects[name]?.dir ?? entryDir
  if (configured !== undefined && existsSync(expandHome(configured))) return { dir: configured, bridgeClone: false }
  const dir = join(layout.clonesDir, checkoutDirName(name))
  return configured === undefined ? { dir, bridgeClone: true } : { dir, bridgeClone: true, configuredDir: configured }
}

/** A raw registry entry as the model policy and runner router read it: `dir` resolved and the personal keys taken from `local.json`. */
export function overlayLocal(entry: Record<string, unknown>, layout: RegistryLayout): Record<string, unknown> {
  const name = typeof entry.name === 'string' ? entry.name : ''
  const local = layout.local.projects[name] ?? {}
  const { dir } = resolveCheckout(layout, name, typeof entry.dir === 'string' ? entry.dir : undefined)
  return { ...entry, ...local, dir }
}
