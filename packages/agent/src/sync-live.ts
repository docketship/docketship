// #2072: the real registry and picker.db sources of `docketship agent run`, built from the machine's config the way the bridge and `hub serve` read it.
// cli-main.ts loads this file with a dynamic import, so the other agent paths never load the config and registry modules.
import { join } from 'node:path'
import type { Config } from '../../../src/config/config.js'
import { layoutFor } from '../../../src/config/local-config.js'
import { EMPTY_DEFAULT_CONFIG, loadDefaultConfig } from '../../../src/policy/default-config.js'
import { readRegistry } from '../../../src/config/registry.js'
import type { AgentSync } from './cli.js'
import { createLedgerReader, registryRepos } from './local-sync.js'

export function realSync(readConfig: () => Config): AgentSync | undefined {
  const config = readConfig()
  return {
    registry: () => registryRepos(readRegistry(config.registryPath, config.defaultConfigPath === undefined ? EMPTY_DEFAULT_CONFIG : loadDefaultConfig(config.defaultConfigPath), layoutFor(config))),
    ledger: createLedgerReader({ dbPath: join(config.stateDir, 'picker.db'), warn: (message) => console.warn(message) }),
  }
}
