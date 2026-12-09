import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ConfigSchema, DEFAULT_CONFIG_DIR, DEFAULT_STATE_DIR, loadConfig } from '../../src/config/config.js'

describe('loadConfig', () => {
  it('tells the user where to create a config when none exists, without a raw ENOENT', () => {
    expect(() => loadConfig('/tmp/does-not-exist-docketship/config.json')).toThrow(
      'create one at /tmp/does-not-exist-docketship/config.json',
    )
  })
})

describe('default directories (#1428)', () => {
  it('sit under ~/.config/docketship and ~/.local/state/docketship', () => {
    expect(DEFAULT_CONFIG_DIR).toBe(join(homedir(), '.config', 'docketship'))
    expect(DEFAULT_STATE_DIR).toBe(join(homedir(), '.local', 'state', 'docketship'))
  })
})

describe('config.example.json', () => {
  const examplePath = fileURLToPath(new URL('../../config.example.json', import.meta.url))

  it('#704: parses through loadConfig', () => {
    expect(loadConfig(examplePath).port).toBe(8977)
  })

  it('#704: names no machine path of James and no claude-conductor project', () => {
    expect(readFileSync(examplePath, 'utf8')).not.toMatch(/\/Users\/james|claude-conductor/)
  })
})

describe('ConfigSchema', () => {
  it('#4115: defaults port to the hub\'s own default port, not the deleted bridge\'s', () => {
    const parsed = ConfigSchema.parse({
      t3Url: 'http://127.0.0.1:3773',
      default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
    })
    expect(parsed.port).toBe(8977)
  })

  it('defaults prefsPath to prefs.json under the config dir', () => {
    const parsed = ConfigSchema.parse({
      t3Url: 'http://127.0.0.1:3773',
      default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
    })
    expect(parsed.prefsPath).toBe(`${DEFAULT_CONFIG_DIR}/prefs.json`)
  })

  it('#3301: accepts t3Origins as a list of origin strings and leaves it unset by default', () => {
    const base = {
      t3Url: 'http://127.0.0.1:3773',
      default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
    }
    expect(ConfigSchema.parse(base).t3Origins).toBeUndefined()
    expect(ConfigSchema.parse({ ...base, t3Origins: ['t3code://app'] }).t3Origins).toEqual(['t3code://app'])
    expect(() => ConfigSchema.parse({ ...base, t3Origins: [''] })).toThrow()
  })

  it('#3299: accepts hub.origin as an https origin and rejects a path, a trailing slash or plain http', () => {
    const base = {
      t3Url: 'http://127.0.0.1:3773',
      default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
    }
    expect(ConfigSchema.parse(base).hub).toBeUndefined()
    expect(ConfigSchema.parse({ ...base, hub: { origin: 'https://hub-mac.tailnet-example.ts.net:8977' } }).hub?.origin).toBe('https://hub-mac.tailnet-example.ts.net:8977')
    for (const origin of ['https://hub-mac.tailnet-example.ts.net:8977/', 'https://hub-mac.tailnet-example.ts.net/x', 'http://hub-mac.tailnet-example.ts.net:8977', 'hub-mac']) {
      expect(() => ConfigSchema.parse({ ...base, hub: { origin } }), origin).toThrow()
    }
  })

  it('#816: runs the work-graph loop unless the config sets workGraph false', () => {
    const base = {
      t3Url: 'http://127.0.0.1:3773',
      default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
    }
    expect(ConfigSchema.parse(base).workGraph).toBe(true)
    expect(ConfigSchema.parse({ ...base, workGraph: false }).workGraph).toBe(false)
  })

  it('#465: drops a presencePath key from the parsed config, since the runner router reads no presence file', () => {
    const parsed = ConfigSchema.parse({
      t3Url: 'http://127.0.0.1:3773',
      default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
      presencePath: '/tmp/presence',
    })
    expect(parsed).not.toHaveProperty('presencePath')
  })
})

describe('ConfigSchema stateStore', () => {
  const base = {
    t3Url: 'http://127.0.0.1:3773',
    default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
  }
  it('docketship#1030: stateStore is optional and carries a url', () => {
    expect(ConfigSchema.parse(base).stateStore).toBeUndefined()
    expect(ConfigSchema.parse({ ...base, stateStore: { url: 'sqlite:/data/state.sqlite' } }).stateStore).toEqual({ url: 'sqlite:/data/state.sqlite' })
    expect(() => ConfigSchema.parse({ ...base, stateStore: { url: '' } })).toThrow()
  })
})

describe('ConfigSchema usage', () => {
  const base = {
    t3Url: 'http://127.0.0.1:3773',
    default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
  }
  it('docketship#3314: usage.aliases maps an account key to a name, is optional, and refuses an empty name or an unknown key', () => {
    expect(ConfigSchema.parse(base).usage).toBeUndefined()
    expect(ConfigSchema.parse({ ...base, usage: {} }).usage).toEqual({ aliases: {} })
    expect(ConfigSchema.parse({ ...base, usage: { aliases: { '0123456789abcdef': 'Work' } } }).usage).toEqual({ aliases: { '0123456789abcdef': 'Work' } })
    expect(() => ConfigSchema.parse({ ...base, usage: { aliases: { '0123456789abcdef': '' } } })).toThrow()
    expect(() => ConfigSchema.parse({ ...base, usage: { alias: {} } })).toThrow()
  })
})

describe('ConfigSchema environments (#4012)', () => {
  const base = {
    t3Url: 'http://127.0.0.1:3773',
    default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
  }
  const beta = { id: 'beta', label: 'Beta', t3Url: 'http://beta:3773', tokenEnv: 'BETA_TOKEN' }

  it('keeps no feed key on an environment: a config written before the peer feed was deleted still loads, and its feedUrl and feedTokenEnv are dropped', () => {
    const parsed = ConfigSchema.parse({ ...base, environments: [{ ...beta, feedUrl: 'http://beta:8976', feedTokenEnv: 'BETA_FEED_TOKEN', instanceMap: { claudeAgent: 'claudeAgent_2' } }] })
    expect(parsed.environments).toEqual([{ ...beta, instanceMap: { claudeAgent: 'claudeAgent_2' } }])
    expect(Object.keys(parsed.environments?.[0] ?? {})).not.toContain('feedUrl')
    expect(Object.keys(parsed.environments?.[0] ?? {})).not.toContain('feedTokenEnv')
  })

  it('accepts a feedUrl with no feedTokenEnv, which the schema refused before', () => {
    expect(ConfigSchema.parse({ ...base, environments: [{ ...beta, feedUrl: 'http://beta:8976' }] }).environments).toEqual([beta])
  })
})

