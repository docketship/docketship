// docketship#408: `cloud_profile` names the cloud profile whose month-to-date spend the nightly review records as the repo's `cloud-cost` score. A repo without it has no cloud billing source.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readRegistry } from '../../src/config/registry.js'

describe('readRegistry cloud_profile', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  const read = (entries: unknown[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'registry-cloud-profile-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'registry.json'), JSON.stringify(entries))
    return readRegistry(join(dir, 'registry.json'))
  }

  it('is the profile name of an entry that sets a non-empty string, and unset for the others', () => {
    const projects = read([
      { name: 'a', dir: '/a', cloud_profile: 'acme-prod' },
      { name: 'b', dir: '/b' },
      { name: 'c', dir: '/c', cloud_profile: '' },
    ])
    expect(projects.map((p) => p.cloud_profile)).toEqual(['acme-prod', undefined, undefined])
  })

  it('warns and leaves the repo without a cloud source for a value that is not a string', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const [project] = read([{ name: 'a', dir: '/a', cloud_profile: 7 }])
    expect(project?.cloud_profile).toBeUndefined()
    expect(write.mock.calls.join('')).toContain('cloud_profile must be a string')
    write.mockRestore()
  })
})
