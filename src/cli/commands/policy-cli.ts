// CONFIG-1 (#148), CONFIG-2 (#37). Wired as `docketship policy <repo>`: prints each repo-policy key with the layer that set it.
import { loadConfig } from '../../config/config.js'
import { EMPTY_DEFAULT_CONFIG, loadDefaultConfig } from '../../policy/default-config.js'
import { POLICY_KEYS } from '../../policy/keys.js'
import { readRepoFile } from '../../policy/repo-file.js'
import { resolvePolicy, type ResolvedPolicy } from '../../policy/resolver.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'
import type { GitHubPort } from '../../ports/index.js'
import { layoutFor } from '../../config/local-config.js'
import { readRegistry } from '../../config/registry.js'
import { parseGithubRepo } from '../../producer/picker/tracker.js'
import { ports } from '../../ports/index.js'

import { errorMessage } from '../../util/errors.js'
import { parseCommandArgs } from '../args.js'
export interface PolicyIo {
  out(text: string): void
  err(text: string): void
  /** CONFIG-2 (#37): the `gh` seam the override file is read through. Defaults to the real `gh`. */
  gh?: Pick<GitHubPort, 'run'>
}

const USAGE = 'usage: docketship policy [--config <path>] [--scope <scope>] <repo>\n'

type Risk = 'low' | 'some' | 'high'
const RISKS: readonly unknown[] = ['low', 'some', 'high']

/**
 * #655: the merge fields of conductor's `master-policy show <repo> --scope <scope>`, resolved from the layers `keys` holds.
 * A key still at its package default reads as unset, as in the brief's `Policy:` line (`createPolicySource`): no `risk` reads `some`.
 * `decide` is always `guess`: a picker thread never asks mid-build. Presence-dependent fields (continue, cap, notify, runner) stay in conductor.
 */
export function resolveShowFields(keys: ResolvedPolicy, scope: string): Record<string, unknown> {
  const flatRisk = (): Risk | undefined => {
    const { value, layer, capped } = keys.risk
    // A package-default risk the ceiling raised (docketship#4088) reads as set: the ceiling is a declared floor.
    return (layer !== 'package' || capped !== undefined) && RISKS.includes(value) ? (value as Risk) : undefined
  }
  const scoped = (keys.scope_risk.value as Record<string, unknown> | undefined)?.[scope]
  const risk: Risk = RISKS.includes(scoped) ? (scoped as Risk) : (flatRisk() ?? 'some')
  const storyDefault = keys.story_default.value === 'active' || keys.story_default.value === 'proposed' ? keys.story_default.value : risk === 'low' ? 'active' : 'proposed'
  return {
    scope,
    risk,
    ship: risk === 'high' ? 'draft' : 'ready',
    merge: risk === 'low' && keys.auto_merge.value === true,
    decide: 'guess',
    merge_hold: keys.merge_hold.value,
    story_default: storyDefault,
    approval_labels: keys.approval_labels.value ?? [],
    autostart: keys.autostart.value ?? null,
    holds: keys.holds.value ?? [],
  }
}

/** The repo's resolved policy keys (registry entry, default config and the repo's committed override file), or null after `io.err` named an invalid override file. docketship#3844: the stale-red backfill reads `merge_hold` through it. */
export async function resolveKeys(repo: string, configPath: string, io: Pick<PolicyIo, 'err' | 'gh'>): Promise<ResolvedPolicy | null> {
  const config = loadConfig(configPath)
  const defaults = config.defaultConfigPath === undefined ? EMPTY_DEFAULT_CONFIG : loadDefaultConfig(config.defaultConfigPath)
  // The repo's own entry only. `readRegistry` without defaults keeps the override layer separate from the default config.
  // The layout is the bridge's (`layoutFor`), so an entry that leaves `dir` to local.json is read, not skipped (#678).
  const entry = readRegistry(config.registryPath, undefined, layoutFor(config)).find((project) => project.name === repo || parseGithubRepo(project.tracker ?? null) === repo)
  const override = entry === undefined ? {} : Object.fromEntries(POLICY_KEYS.flatMap((key) => (entry[key] === undefined ? [] : [[key, entry[key]]])))
  // The repo's committed override file, read through the GitHub API. A repo with no GitHub tracker has none.
  const githubRepo = parseGithubRepo(entry?.tracker ?? null) ?? (repo.includes('/') ? repo : null)
  const file = githubRepo === null ? null : await readRepoFile(githubRepo, null, io.gh ?? ghPort, ports().clock.now())
  if (file?.invalid !== undefined) {
    io.err(`${file.invalid}\n`)
    return null
  }
  return resolvePolicy(defaults, override, file?.policy ?? null)
}

/** docketship#4088: each key the workspace ceiling changed carries `note: 'capped by ceiling'` beside `capped`, so the printed JSON names the cap in words. */
function withCappedNotes(keys: ResolvedPolicy): Record<string, unknown> {
  return Object.fromEntries(Object.entries(keys).map(([key, resolved]) => [key, resolved.capped === undefined ? resolved : { ...resolved, note: 'capped by ceiling' }]))
}

export async function runPolicy(argv: string[], io: PolicyIo): Promise<number> {
  const parsed = parseCommandArgs(argv, { options: { scope: { type: 'string' } }, allowPositionals: true }, io, USAGE)
  if (parsed === undefined) return 1
  const { configPath, positionals: [repo, ...extra] } = parsed
  const { scope } = parsed.values
  if (repo === undefined || extra.length > 0) {
    io.err(USAGE)
    return 2
  }
  try {
    const resolved = await resolveKeys(repo, configPath, io)
    if (resolved === null) return 1
    const keys = resolved
    io.out(`${JSON.stringify({ repo, keys: withCappedNotes(keys), ...(scope === undefined ? {} : { resolved: resolveShowFields(keys, scope) }) }, null, 2)}\n`)
    return 0
  } catch (error) {
    io.err(`${errorMessage(error)}\n`)
    return 1
  }
}

export function policyMain(argv: string[]): Promise<number> {
  return runPolicy(argv, { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) })
}
