// docketship#5222: the agent's one reader of `~/.config/docketship/config.json`. A machine `docketship join` set up before #5222 has no such file, and
// `loadConfig` throws on a missing one, which stopped the agent before its hub link came up while its service still read as running.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_CONFIG_DIR, loadConfig, minimalConfig, type Config } from '../../../src/config/config.js'

/** Reads the config at each call, so an edit applies at the next read. A missing file logs one line naming it, once, and reads as `minimalConfig`: no registry, so the hub link still comes up. */
export function agentConfig(warn: (line: string) => void, path: string = join(DEFAULT_CONFIG_DIR, 'config.json')): () => Config {
  let warned = false
  return () => {
    if (existsSync(path)) return loadConfig(path)
    if (!warned) {
      warned = true
      warn(`agent: no config at ${path}; this machine reports its threads with no registry repos until \`docketship setup\` or \`docketship join\` writes one`)
    }
    return minimalConfig(path)
  }
}
