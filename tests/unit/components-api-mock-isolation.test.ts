// docketship#5245: the `components` vitest project runs with isolate: false, so a worker keeps its module cache across test files (#2495).
// A file that mocks src/page/api.js binds every module it imports (src/page/components/row.tsx among them) to that mock, and the next file
// in the worker reads the mocked fetchRowLog: page-row-log.test.tsx failed 8 of 12 tests with an empty fetch list. A file that mocks api.js
// drops the cache in an afterAll, so the next file imports its own copy.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const unitDir = fileURLToPath(new URL('./', import.meta.url))

const mocksApi = (source: string): boolean => /vi\.mock\(\s*['"][^'"]*src\/page\/api\.js['"]/.test(source)
const resetsModulesAfterAll = (source: string): boolean => /afterAll\(\s*(?:async\s*)?\(\)\s*=>\s*\{[^}]*vi\.resetModules\(\)/.test(source)

describe('components project: a file that mocks src/page/api.js resets the module cache after the file', () => {
  it('flags a file that mocks api.js and has no afterAll resetModules (the v2-rows-page.test.tsx of #5257)', () => {
    const leaking = `vi.mock('../../src/page/api.js', () => ({ fetchRowLog: vi.fn(async () => 'log') }))\n`
    const resetting = `${leaking}afterAll(() => {\n  vi.resetModules()\n})\n`
    expect(mocksApi(leaking) && !resetsModulesAfterAll(leaking)).toBe(true)
    expect(mocksApi(resetting) && !resetsModulesAfterAll(resetting)).toBe(false)
  })

  it('holds for every tests/unit/*.test.tsx file', () => {
    const leaking = readdirSync(unitDir)
      .filter((name) => name.endsWith('.test.tsx'))
      .filter((name) => {
        const source = readFileSync(join(unitDir, name), 'utf8')
        return mocksApi(source) && !resetsModulesAfterAll(source)
      })
    expect(leaking).toEqual([])
  })
})
