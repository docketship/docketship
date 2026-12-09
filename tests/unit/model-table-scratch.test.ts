// #1098: the nightly run's scratch repo (tests/helpers/model-table-scratch.ts) is the workspace root of every probe thread.
// Run 43010634380 (2026-11-11) printed `ProviderWorkspaceMissingError` for all six cells: the contract test made the repo
// inside an `it`, and tests/helpers/tmp-setup.ts removes a tmpDir made in an `it` when that `it` ends, before any thread started.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { git } from '../helpers/git-fixture.js'
import { scratchRepo } from '../helpers/model-table-scratch.js'

describe('scratchRepo', () => {
  let root = ''
  beforeAll(() => {
    root = scratchRepo()
  })

  it('is a git repo with one commit holding README.md', () => {
    expect(git(root, 'rev-list', '--count', 'HEAD').trim()).toBe('1')
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toContain('model table probe')
  })

  it('still exists in a later test, which is where every cell launches its thread', () => {
    expect(existsSync(root)).toBe(true)
  })
})

describe('tests/contract/model-table.contract.test.ts', () => {
  it('makes the scratch repo in beforeAll, so no test ends before a cell launches', () => {
    const source = readFileSync(join(import.meta.dirname, '../contract/model-table.contract.test.ts'), 'utf8')
    expect(source).toMatch(/beforeAll\(async \(\) => \{[^}]*scratchRepo\(\)/)
  })
})
