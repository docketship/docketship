// docketship#1494: `write_epic_ids` marks a registry repo the picker may write an epic's `id:` line into. A repo without it is read only.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readRegistry } from '../../src/config/registry.js'

describe('readRegistry write_epic_ids', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  const read = (entries: unknown[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'registry-write-epic-ids-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'registry.json'), JSON.stringify(entries))
    return readRegistry(join(dir, 'registry.json'))
  }

  it('is true only for an entry that sets it to true', () => {
    const projects = read([
      { name: 'a', dir: '/a', write_epic_ids: true },
      { name: 'b', dir: '/b', write_epic_ids: false },
      { name: 'c', dir: '/c' },
    ])
    expect(projects.map((p) => p.write_epic_ids)).toEqual([true, undefined, undefined])
  })

  it('warns and keeps the repo read only for a value that is not a boolean', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const [project] = read([{ name: 'a', dir: '/a', write_epic_ids: 'yes' }])
    expect(project?.write_epic_ids).toBeUndefined()
    expect(write.mock.calls.join('')).toContain('write_epic_ids must be a boolean')
    write.mockRestore()
  })
})
