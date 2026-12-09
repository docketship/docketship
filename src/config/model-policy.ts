import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { settingsFor, type Config, type ProviderInstance } from './config.js'
import { overlayLocal, type RegistryLayout } from './local-config.js'
import { normalizeProject } from './project-path.js'

import { errorMessage } from '../util/errors.js'
// #96: a Start runs the model the repo's registry entry names. The rule copies claude-conductor's
// `lib/master_policy.py`: roles.parent.model, else entry.parent, else fable. The bridge reads the registry
// itself (issue #51: docketship calls no claude-conductor policy binary).

interface ModelPolicyHit {
  modelSelection: { instanceId: string; model: string }
  policyModel: string
}
interface ModelPolicyMiss {
  reason: string
}
export type ModelPolicyResult = ModelPolicyHit | ModelPolicyMiss

export interface ModelPolicyOptions {
  registryPath: string | undefined
  providers: () => ProviderInstance[]
  /** #145: the policy resolves its slug in the instance `settingsFor(config, root)` names. */
  config: Pick<Config, 'default' | 'projects'>
  /** CONFIG-3 (#38): this machine's `local.json` and clone dir. Set, an entry's `dir` and `parent` come from there first. */
  layout?: () => RegistryLayout | undefined
}

const DEFAULT_PARENT = 'fable'

function expandHome(path: string): string {
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** `#96:` roles.parent.model, else entry.parent, else fable. */
function parentModelName(entry: Record<string, unknown>): string {
  const roles = entry.roles
  const parent = isRecord(roles) ? roles.parent : undefined
  return (isRecord(parent) ? nonEmptyString(parent.model) : undefined) ?? nonEmptyString(entry.parent) ?? DEFAULT_PARENT
}

/** Numeric segment compare: `5-1` beats `5`, `5-5` beats `4-8`. */
function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0)
    if (diff !== 0) return diff
  }
  return a.length - b.length
}

/** The newest `claude-<name>-<version>` slug in the `instanceId` instance, or undefined. */
function newestSlug(providers: readonly ProviderInstance[], instanceId: string, name: string): string | undefined {
  const instance = providers.find((p) => p.instanceId === instanceId)
  if (instance === undefined) return undefined
  const pattern = new RegExp(`^claude-${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+(?:-\\d+)*)$`)
  let best: { slug: string; version: number[] } | undefined
  for (const { model } of instance.models) {
    const match = pattern.exec(model)
    if (match?.[1] === undefined) continue
    const version = match[1].split('-').map(Number)
    if (best === undefined || compareVersions(version, best.version) > 0) best = { slug: model, version }
  }
  return best?.slug
}

export function createModelPolicy(opts: ModelPolicyOptions): (root: string) => Promise<ModelPolicyResult> {
  return async (root) => {
    if (opts.registryPath === undefined) return { reason: 'no registry configured' }
    let registry: unknown
    try {
      registry = JSON.parse(await readFile(opts.registryPath, 'utf8'))
    } catch (error) {
      return { reason: `registry unreadable: ${errorMessage(error)}` }
    }
    if (!Array.isArray(registry)) return { reason: 'registry unreadable: not a JSON array' }
    const wanted = normalizeProject(root)
    let layout: RegistryLayout | undefined
    try {
      layout = opts.layout?.()
    } catch (error) {
      return { reason: `local config unreadable: ${errorMessage(error)}` }
    }
    const entries = registry.map((e: unknown) => (isRecord(e) && layout !== undefined ? overlayLocal(e, layout) : e))
    const entry = entries.find(
      (e: unknown): e is Record<string, unknown> => isRecord(e) && typeof e.dir === 'string' && normalizeProject(expandHome(e.dir)) === wanted,
    )
    if (entry === undefined) return { reason: `no registry entry for ${wanted}` }
    const roles = isRecord(entry.roles) ? entry.roles : undefined
    const provider = (isRecord(roles?.parent) ? roles.parent.provider : undefined) ?? entry.provider
    if (provider !== undefined && provider !== 'anthropic') {
      return { reason: `provider ${JSON.stringify(provider)} has no T3 mapping` }
    }
    const policyModel = parentModelName(entry)
    const { instanceId } = settingsFor(opts.config, root).modelSelection
    const slug = newestSlug(opts.providers(), instanceId, policyModel)
    if (slug === undefined) return { reason: `no claude-${policyModel}-<version> model in ${instanceId}` }
    return { modelSelection: { instanceId, model: slug }, policyModel }
  }
}
