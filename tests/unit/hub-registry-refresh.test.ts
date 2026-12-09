// docketship#2416: Go adds a repo to the registry file, and the hub's cached registry read shows it at once instead of after the minute's TTL.
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { addRegistryRepos } from '../../src/config/registry-add.js'
import { registryProjects, withHubRegistryPath } from '../../packages/hub/src/serve-live.ts'
import { tmpDir } from '../helpers/tmp.js'

type Config = Parameters<typeof registryProjects>[0]
/** A hub config reads a registry entry that names no `dir` through the local config's layout, so the config names a local.json that does not exist (it reads as empty). */
const configAt = (registryPath: string | undefined): Config => ({ registryPath, localConfigPath: join(tmpDir('docketship-hub-local-'), 'local.json'), stateDir: tmpDir('docketship-hub-state-') }) as Config

describe('registryProjects.refresh', () => {
  it('reads the registry file again on the next call, without waiting out the cache', () => {
    const path = join(tmpDir('docketship-hub-registry-'), 'projects.json')
    const projects = registryProjects(configAt(path), () => undefined)
    expect(projects()).toEqual([])
    addRegistryRepos(path, ['octo/new-thing'])
    expect(projects()).toEqual([])
    projects.refresh()
    expect(projects().map((project) => project.tracker)).toEqual(['github octo/new-thing'])
  })
})

describe('withHubRegistryPath', () => {
  it('keeps a path the config names', () => {
    expect(withHubRegistryPath(configAt('/x/projects.json')).registryPath).toBe('/x/projects.json')
  })

  it('names projects.json in the config directory when the config names none', () => {
    expect(withHubRegistryPath(configAt(undefined)).registryPath).toMatch(/[\\/]\.config[\\/]docketship[\\/]projects\.json$/)
  })
})
