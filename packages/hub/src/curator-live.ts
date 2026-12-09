// docketship#4222: what `serve-live` hands `startHubServer` as `options.curator`. The curator runs only where the hub config names a model command, as the answer pass does (`answerPass.command`).
import { createCommandCurator } from '../../../src/adapters/curator-model.ts'
import type { Config } from '../../../src/config/config.ts'
import type { GitHubPort } from '../../../src/ports/index.ts'
import { createThreadFacts } from './curator-facts.ts'
import type { CuratorOptions } from './curator.ts'

type Run = Parameters<typeof createCommandCurator>[2]
type CuratorConfig = Pick<Config, 'curator'>

/**
 * The curator's model call and PR facts, or undefined when the config has no `curator.command`.
 * The digest comes from the hub's agent link (`AgentLink.digest`, docketship#4221), so `startHubServer` reads it, not this function.
 */
export function curatorOptionsOf(config: CuratorConfig, gh: Pick<GitHubPort, 'run'>, run?: Run): (Pick<CuratorOptions, 'curator'> & { facts: ReturnType<typeof createThreadFacts> }) | undefined {
  if (config.curator === undefined) return undefined
  return {
    curator: createCommandCurator(config.curator.command as [string, ...string[]], config.curator.timeoutMs, run),
    facts: createThreadFacts({ gh }),
  }
}

/** The line the hub prints at start: whether a settled thread proposes lessons on this hub. */
export function curatorHealthLine(config: CuratorConfig): string {
  return config.curator === undefined ? 'curator: off (the hub config has no curator.command), no settled thread proposes lessons' : `curator: on (model command ${config.curator.command[0]})`
}
