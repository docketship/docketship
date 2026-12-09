// docketship#2801, #2852: #2368 deleted the bridge (`src/server.ts`, `src/app.ts`, `src/app/`, `src/server/`, `src/sync/`). `sandbox up` starts a hub, so nothing `src/sandbox/commands.ts` reaches, directly or through a helper, may live under those paths.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { findImportChain } from '../helpers/import-graph.js'

const REPO_ROOT = join(import.meta.dirname, '..', '..')
const BRIDGE_PATHS = [/^src\/server\//, /^src\/server\.tsx?$/, /^src\/app\//, /^src\/app\.tsx?$/, /^src\/sync\//]
const isBridge = (file: string): boolean => BRIDGE_PATHS.some((path) => path.test(file))

const roots: string[] = []
/** A temp repo whose files are `files` (path relative to the repo root -> source). */
function fixtureRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'docketship-import-graph-'))
  roots.push(root)
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), source)
  }
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('src/sandbox/commands.ts import graph (#2852)', () => {
  it('reaches no file under src/server/, src/server.ts, src/app/, src/app.ts or src/sync/', () => {
    expect(findImportChain(REPO_ROOT, 'src/sandbox/commands.ts', isBridge)).toBeNull()
  })

  it('the walk over the real tree resolves files: it reaches src/ports/index.ts through src/sandbox/commands.ts', () => {
    expect(findImportChain(REPO_ROOT, 'src/sandbox/commands.ts', (file) => file === 'src/ports/index.ts')).toEqual(['src/sandbox/commands.ts', 'src/ports/index.ts'])
  })

  it('names the chain when a sandbox file reaches src/server.ts through a helper', () => {
    const root = fixtureRepo({
      'src/sandbox/commands.ts': "import { x } from './x.js'\nexport const c = x\n",
      'src/sandbox/x.ts': "import { help } from '../helper.js'\nexport const x = help\n",
      'src/helper.ts': "import { serve } from './server.js'\nexport const help = serve\n",
      'src/server.ts': 'export const serve = 1\n',
    })
    expect(findImportChain(root, 'src/sandbox/commands.ts', isBridge)).toEqual(['src/sandbox/commands.ts', 'src/sandbox/x.ts', 'src/helper.ts', 'src/server.ts'])
  })

  it('follows a dynamic import(), a re-export and a directory index', () => {
    const root = fixtureRepo({
      'src/sandbox/commands.ts': "export * from './a.js'\nexport const load = () => import('../lazy.js')\n",
      'src/sandbox/a.ts': "export { z } from '../app'\n",
      'src/app/index.ts': 'export const z = 1\n',
      'src/lazy.ts': "import './sync/store.js'\n",
      'src/sync/store.ts': 'export {}\n',
    })
    expect(findImportChain(root, 'src/sandbox/commands.ts', (file) => file.startsWith('src/app/'))).toEqual(['src/sandbox/commands.ts', 'src/sandbox/a.ts', 'src/app/index.ts'])
    expect(findImportChain(root, 'src/sandbox/commands.ts', (file) => file.startsWith('src/sync/'))).toEqual(['src/sandbox/commands.ts', 'src/lazy.ts', 'src/sync/store.ts'])
  })

  it('returns null for a graph with a cycle and no forbidden file', () => {
    const root = fixtureRepo({
      'src/sandbox/commands.ts': "import './a.js'\n",
      'src/sandbox/a.ts': "import './commands.js'\nimport 'node:fs'\nimport 'vitest'\n",
    })
    expect(findImportChain(root, 'src/sandbox/commands.ts', isBridge)).toBeNull()
  })
})
