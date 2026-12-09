import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkoutDirName, EMPTY_LOCAL_CONFIG, loadLocalConfig, resolveCheckout } from '../../src/config/local-config.js'
import { createModelPolicy } from '../../src/config/model-policy.js'
import { readRegistry } from '../../src/config/registry.js'
import { EMPTY_DEFAULT_CONFIG } from '../../src/policy/default-config.js'
import { tmpDir } from '../helpers/tmp.js'

function tmp(): string {
  const dir = tmpDir('local-config-')
  return dir
}

describe('loadLocalConfig', () => {
  it('reads a missing file as an empty config', () => {
    expect(loadLocalConfig(join(tmp(), 'local.json'))).toEqual(EMPTY_LOCAL_CONFIG)
  })

  it('names the file and the bad key when the config does not parse', () => {
    const path = join(tmp(), 'local.json')
    writeFileSync(path, JSON.stringify({ projects: { alpha: { dir: 7 } } }))
    expect(() => loadLocalConfig(path)).toThrow(/local\.json/)
  })
})

describe('checkoutDirName', () => {
  it('keeps a hostile project name inside clonesDir', () => {
    expect(checkoutDirName('../../escape')).toBe('__.._escape')
    expect(checkoutDirName('..')).toBe('_')
    expect(checkoutDirName('')).toBe('_')
    expect(checkoutDirName('docketship')).toBe('docketship')
  })
})

describe('resolveCheckout', () => {
  const clonesDir = '/state/clones'

  it('takes the local config dir over the entry dir when both exist', () => {
    const local = tmp()
    const legacy = tmp()
    const layout = { local: { projects: { alpha: { dir: local } }, views: [] }, clonesDir }
    expect(resolveCheckout(layout, 'alpha', legacy)).toEqual({ dir: local, bridgeClone: false })
  })

  it('takes the entry dir when the local config names none', () => {
    const legacy = tmp()
    expect(resolveCheckout({ local: EMPTY_LOCAL_CONFIG, clonesDir }, 'alpha', legacy)).toEqual({ dir: legacy, bridgeClone: false })
  })

  it('falls back to the bridge clone when the entry dir does not exist on this machine', () => {
    expect(resolveCheckout({ local: EMPTY_LOCAL_CONFIG, clonesDir }, 'alpha', '/Users/someone-else/alpha')).toEqual({
      dir: '/state/clones/alpha',
      bridgeClone: true,
      configuredDir: '/Users/someone-else/alpha',
    })
  })

  it('uses the bridge clone when nothing names a dir', () => {
    expect(resolveCheckout({ local: EMPTY_LOCAL_CONFIG, clonesDir }, 'alpha')).toEqual({ dir: '/state/clones/alpha', bridgeClone: true })
  })
})

describe('readRegistry with a layout', () => {
  it('keeps an entry that has no dir and resolves its dir to the bridge clone', () => {
    const dir = tmp()
    const registry = join(dir, 'projects.json')
    writeFileSync(registry, JSON.stringify([{ name: 'alpha', tracker: 'github acme/alpha', risk: 'low' }]))
    const projects = readRegistry(registry, EMPTY_DEFAULT_CONFIG, { local: EMPTY_LOCAL_CONFIG, clonesDir: join(dir, 'clones') })
    expect(projects).toEqual([{ name: 'alpha', dir: join(dir, 'clones', 'alpha'), bridgeClone: true, tracker: 'github acme/alpha', risk: 'low' }])
  })

  it('still skips an entry with no dir when no layout is given', () => {
    const dir = tmp()
    const registry = join(dir, 'projects.json')
    writeFileSync(registry, JSON.stringify([{ name: 'alpha' }]))
    expect(readRegistry(registry)).toEqual([])
  })
})

describe('createModelPolicy with a layout', () => {
  const providers = [{ instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet' }, { model: 'claude-fable-5-1', label: 'Fable' }] }]
  const config = {
    default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' }, runtimeMode: 'full-access' as const, interactionMode: 'default' as const },
    projects: {},
  }

  it('reads parent from local.json over the entry, and finds an entry by its bridge clone dir', async () => {
    const dir = tmp()
    const registryPath = join(dir, 'projects.json')
    writeFileSync(registryPath, JSON.stringify([{ name: 'alpha', parent: 'sonnet' }]))
    const clonesDir = join(dir, 'clones')
    const policy = createModelPolicy({
      registryPath,
      providers: () => providers,
      config,
      layout: () => ({ local: { projects: { alpha: { parent: 'fable' } }, views: [] }, clonesDir }),
    })
    expect(await policy(join(clonesDir, 'alpha'))).toEqual({ modelSelection: { instanceId: 'claudeAgent', model: 'claude-fable-5-1' }, policyModel: 'fable' })
  })
})

describe('ENV-3 (#743): environments.<id>.projects.<repo>.dir', () => {
  it('names the file when a remote project holds a key other than dir', () => {
    const path = join(tmp(), 'local.json')
    writeFileSync(path, JSON.stringify({ environments: { beta: { projects: { widgets: { cap: 3 } } } } }))
    expect(() => loadLocalConfig(path)).toThrow(/local\.json/)
  })
})
