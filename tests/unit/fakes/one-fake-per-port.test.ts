// #3259 (restores the guard #2252 deleted; #1070's first Done-when item): `tests/` holds one `fakeT3`, and every port in
// src/ports/types.ts has its one fake in tests/helpers/fakes/. A second definition or a port without a fake fails here.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const TESTS = join(ROOT, 'tests')
const FAKES = join(TESTS, 'helpers', 'fakes')

/** Each port of `Ports` (src/ports/types.ts), the file under tests/helpers/fakes/ that holds its fake, and the fake's name. */
const PORT_FAKES = {
  GitHubPort: { file: 'github.ts', fake: 'fakeGitHub' },
  GitPort: { file: 'git.ts', fake: 'fakeGit' },
  T3Port: { file: 't3.ts', fake: 'fakeT3' },
  StatePort: { file: 'state.ts', fake: 'fakeState' },
  Clock: { file: 'clock.ts', fake: 'fakeClock' },
  Env: { file: 'env.ts', fake: 'fakeEnv' },
} as const

/** `function fakeT3` or `const fakeT3` (also `export`, `async`, `let`) at the start of a line. */
const FAKE_T3_DEFINITION = /^[ \t]*(?:export[ \t]+)?(?:async[ \t]+)?(?:function|const|let)[ \t]+fakeT3\b/m

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : tsFiles(path)
    return /\.tsx?$/.test(entry.name) ? [path] : []
  })
}

/** Paths under `root` (relative to it) whose source defines `fakeT3`. */
function fakeT3Definitions(root: string): string[] {
  return tsFiles(root)
    .filter((path) => FAKE_T3_DEFINITION.test(readFileSync(path, 'utf8')))
    .map((path) => relative(root, path))
    .sort()
}

/** The type names of the fields in `interface Ports { ... }`, read from source text. */
function portsFieldTypes(source: string): string[] {
  const body = /export interface Ports \{([^}]*)\}/.exec(source)?.[1] ?? ''
  return [...body.matchAll(/^\s*\w+:\s*(\w+)\s*$/gm)].map((match) => match[1] ?? '')
}

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('one fakeT3 in tests/', () => {
  it('finds exactly tests/helpers/fakes/t3.ts', () => {
    expect(fakeT3Definitions(TESTS)).toEqual(['helpers/fakes/t3.ts'])
  })

  it('lists a second definition, whatever its keyword', () => {
    const root = mkdtempSync(join(tmpdir(), 'one-fake-per-port-'))
    scratch.push(root)
    mkdirSync(join(root, 'unit'))
    writeFileSync(join(root, 'a.ts'), 'export function fakeT3() { return 1 }\n')
    writeFileSync(join(root, 'unit', 'b.test.ts'), 'const fakeT3 = () => 2\n')
    writeFileSync(join(root, 'unit', 'c.test.ts'), "import { fakeT3 } from '../a.js'\nconst x = fakeT3()\n")
    expect(fakeT3Definitions(root)).toEqual(['a.ts', 'unit/b.test.ts'])
  })
})

describe('one fake for each port', () => {
  const types = readFileSync(join(ROOT, 'src', 'ports', 'types.ts'), 'utf8')

  it('names a fake for every port the `Ports` interface lists', () => {
    expect(portsFieldTypes(types).sort()).toEqual(Object.keys(PORT_FAKES).sort())
  })

  it.each(Object.entries(PORT_FAKES))('%s has its fake in tests/helpers/fakes/', (port, { file, fake }) => {
    expect(types).toContain(`export interface ${port}`)
    const source = readFileSync(join(FAKES, file), 'utf8')
    expect(source).toMatch(new RegExp(`^export (?:async )?function ${fake}\\b`, 'm'))
  })
})
