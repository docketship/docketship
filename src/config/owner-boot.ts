// docketship#3293: how a process learns who its owner is. A config's `owner` wins; a hub or bridge with none reads `gh api user` once at boot.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { DEFAULT_CONFIG_DIR } from './config.js'
import { OwnerSchema, resolveOwner, setOwner, currentOwner, type Owner } from '../core/owner.js'
import { parseRepoAliases } from '../core/repo-alias.js'
import type { SlugPair } from '../core/repo-rename.js'
import type { GitHubPort } from '../ports/index.js'

/** The `owner` key of the config file at `path`, or `undefined` when the file is missing, unreadable or names no valid owner. Reads nothing else, so a config another command would reject still names its owner. */
export function ownerFromConfigFile(path: string = join(DEFAULT_CONFIG_DIR, 'config.json')): Owner | undefined {
  try {
    if (!existsSync(path)) return undefined
    const parsed = OwnerSchema.safeParse((JSON.parse(readFileSync(path, 'utf8')) as { owner?: unknown }).owner)
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

/** docketship#3339: the `repoAliases` key of the config file at `path`; none when the file is missing, unreadable or the key does not parse. Reads nothing else, like `ownerFromConfigFile`. */
export function repoAliasesFromConfigFile(path: string = join(DEFAULT_CONFIG_DIR, 'config.json')): SlugPair[] {
  try {
    if (!existsSync(path)) return []
    return parseRepoAliases((JSON.parse(readFileSync(path, 'utf8')) as { repoAliases?: unknown }).repoAliases)
  } catch {
    return []
  }
}

/** Installs the owner for this process: the configured one, else the account `gh api user` names. Keeps the default owner when neither answers, and says so through `log`. */
export async function bootOwner(configured: Owner | undefined, gh: Pick<GitHubPort, 'run'>, log: (message: string) => void = () => {}): Promise<Owner> {
  const owner = await resolveOwner(configured, async () => JSON.parse((await gh.run(['api', 'user'])).stdout) as unknown)
  if (owner === null) {
    log(`owner: config names none and gh api user did not answer; briefs name ${JSON.stringify(currentOwner().name)}`)
    return currentOwner()
  }
  setOwner(owner)
  return owner
}

/** The `owner` and `askGate.triggers` keys of the config file, for a hook process that must not fail on a config it cannot fully parse. Missing or unreadable: both absent. */
export function readAskGateConfig(path: string = join(DEFAULT_CONFIG_DIR, 'config.json')): { owner?: Owner; triggers?: readonly string[] } {
  try {
    if (!existsSync(path)) return {}
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { owner?: unknown; askGate?: { triggers?: unknown } }
    const owner = OwnerSchema.safeParse(raw.owner)
    const triggers = z.array(z.string().min(1)).safeParse(raw.askGate?.triggers)
    return { ...(owner.success ? { owner: owner.data } : {}), ...(triggers.success ? { triggers: triggers.data } : {}) }
  } catch {
    return {}
  }
}

/** The `localLabel` key of the config file at `path`: the name of the hub's own machine, which a Run step without a machine runs on. `undefined` when the file is missing, unreadable or names none. */
export function localLabelFromConfigFile(path: string = join(DEFAULT_CONFIG_DIR, 'config.json')): string | undefined {
  try {
    if (!existsSync(path)) return undefined
    const parsed = z.string().min(1).safeParse((JSON.parse(readFileSync(path, 'utf8')) as { localLabel?: unknown }).localLabel)
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}
