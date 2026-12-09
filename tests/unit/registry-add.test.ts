// docketship#2416: the setup page's Go adds each chosen GitHub repo the registry does not list; the writer creates the file when none exists.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { addRegistryRepos } from '../../src/config/registry-add.js'
import { layoutFor } from '../../src/config/local-config.js'
import { readRegistry } from '../../src/config/registry.js'
import { tmpDir } from '../helpers/tmp.js'

const fresh = (): string => join(tmpDir('docketship-registry-add-'), 'config', 'projects.json')
const read = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'))

describe('addRegistryRepos (#2416)', () => {
  it('creates the registry file, and its directory, when none exists', () => {
    const path = fresh()
    expect(existsSync(path)).toBe(false)
    expect(addRegistryRepos(path, ['acme/app'])).toEqual(['acme/app'])
    expect(read(path)).toEqual([{ name: 'app', tracker: 'github acme/app' }])
  })

  it('appends to an existing registry and leaves its other entries as they are', () => {
    const path = fresh()
    addRegistryRepos(path, ['acme/app'])
    writeFileSync(path, JSON.stringify([{ name: 'app', tracker: 'github acme/app', risk: 'high', dir: '/x/app' }]))
    expect(addRegistryRepos(path, ['acme/lib'])).toEqual(['acme/lib'])
    expect(read(path)).toEqual([{ name: 'app', tracker: 'github acme/app', risk: 'high', dir: '/x/app' }, { name: 'lib', tracker: 'github acme/lib' }])
  })

  it('skips a repo the registry already tracks, whatever its case', () => {
    const path = fresh()
    addRegistryRepos(path, ['Acme/App'])
    expect(addRegistryRepos(path, ['acme/app', 'acme/lib'])).toEqual(['acme/lib'])
    expect((read(path) as unknown[]).length).toBe(2)
  })

  it('names a second repo of the same short name by owner and repo', () => {
    const path = fresh()
    addRegistryRepos(path, ['acme/app', 'other/app'])
    expect(read(path)).toEqual([{ name: 'app', tracker: 'github acme/app' }, { name: 'other-app', tracker: 'github other/app' }])
  })

  it('writes a file readRegistry lists with each repo as a tracked project, through the layout a hub config gives', () => {
    const path = fresh()
    addRegistryRepos(path, ['acme/app'])
    const dir = tmpDir('docketship-registry-add-layout-')
    const layout = layoutFor({ localConfigPath: join(dir, 'local.json'), stateDir: dir })
    expect(readRegistry(path, undefined, layout).map((p) => [p.name, p.tracker, p.bridgeClone])).toEqual([['app', 'github acme/app', true]])
  })

  it('leaves a registry that is not a JSON array untouched and says so', () => {
    const path = fresh()
    addRegistryRepos(path, ['acme/app'])
    writeFileSync(path, '{"oops":true}')
    expect(() => addRegistryRepos(path, ['acme/lib'])).toThrow(/expected a JSON array/)
    expect(readFileSync(path, 'utf8')).toBe('{"oops":true}')
  })

  it('writes nothing when every repo is already listed', () => {
    const path = fresh()
    addRegistryRepos(path, ['acme/app'])
    const before = readFileSync(path, 'utf8')
    expect(addRegistryRepos(path, ['acme/app'])).toEqual([])
    expect(readFileSync(path, 'utf8')).toBe(before)
  })
})
