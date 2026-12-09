// #1432: the one place a test builds a `Config`. `ConfigSchema.parse` fills every defaulted field, so a field added to the schema with a
// default reaches each test through this file and no test literal needs an edit.
import { ConfigSchema, type Config } from '../../src/config/config.js'

/** Paths that exist on no machine: a test that reads or writes one fails loudly instead of touching real state. */
const base = {
  t3Url: 'http://127.0.0.1:1',
  port: 0,
  registryPath: '/nonexistent-registry-for-tests/projects.json',
  stateDir: '/nonexistent-state-for-tests',
  prefsPath: '/tmp/p.json',
  t3CacheDir: '/nonexistent-t3-cache-dir-for-tests',
  default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
}

/** A valid `Config` for a test. `overrides` replace top-level fields and are parsed with the base, so an invalid override throws. */
export function testConfig(overrides: Partial<Config> = {}): Config {
  return ConfigSchema.parse({ ...base, ...overrides })
}
