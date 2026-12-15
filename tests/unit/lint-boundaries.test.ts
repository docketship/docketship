// `pnpm lint` runs scripts/lint-boundaries.ts, which keeps the import graph layered: contracts imports nothing internal, core stays below the
// hub, the agent, the page and the adapters, the page loads no hub value, no value-import cycle spans two units, and `src/` root files stay capped.
import { execFile } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { tmpDir } from '../helpers/tmp.js'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const script = join(repoRoot, 'scripts', 'lint-boundaries.ts')
const run = promisify(execFile)

async function lint(cwd: string, args: string[] = []): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, ['--experimental-strip-types', '--no-warnings', script, ...args], { cwd })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failed.code ?? -1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' }
  }
}

function project(files: Record<string, string>): string {
  const root = tmpDir('lint-boundaries-')
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

const lines = (stdout: string): string[] => stdout.trim().split('\n').filter((line) => line !== '')

describe('scripts/lint-boundaries.ts', () => {
  it('passes on this repository', async () => {
    const result = await lint(repoRoot)
    expect(result.stdout).toBe('')
    expect(result.code).toBe(0)
  })

  it('passes a project whose imports all point down the layers', async () => {
    const root = project({
      'packages/contracts/src/index.ts': "import { z } from 'zod'\nexport * from './frame.ts'\nexport const A = z.string()\n",
      'packages/contracts/src/frame.ts': 'export type Frame = { asOf: string }\n',
      'packages/core/src/rows.ts': "import type { Frame } from '@docketship/contracts'\nimport { join } from 'node:path'\nimport type { Stats } from 'node:fs'\nexport const f = (x: Frame, s?: Stats): string => join(x.asOf, String(s))\n",
      'src/core/derive.ts': "import { f } from '../../packages/core/src/rows.js'\nexport const g = f\n",
      'src/page/view.ts': "import type { Row } from '../state/rows.js'\nimport { g } from '../core/derive.js'\nexport const v = (r: Row) => g(r as never)\n",
      'src/state/rows.ts': 'export type Row = { id: string }\n',
      'packages/hub/src/serve.ts': "import { g } from '../../../src/core/derive.js'\nexport const s = g\n",
    })
    const result = await lint(root, ['--no-baseline'])
    expect(result.stdout).toBe('')
    expect(result.code).toBe(0)
  })

  describe('contracts-isolated', () => {
    it('fails a contracts file that imports an internal file outside contracts', async () => {
      const root = project({
        'packages/contracts/src/index.ts': "import { SELECTED } from '../../../src/model-select/types.js'\nimport { z } from 'zod'\nexport const A = [z, SELECTED]\n",
        'src/model-select/types.ts': 'export const SELECTED = 1\n',
      })
      const result = await lint(root, ['--no-baseline'])
      expect(result.code).toBe(1)
      expect(lines(result.stdout)).toEqual([expect.stringMatching(/^packages\/contracts\/src\/index\.ts:1:1 \[contracts-isolated\] .*src\/model-select\/types\.ts/)])
    })

    it('fails a contracts type import of another package by its workspace name', async () => {
      const root = project({
        'packages/contracts/src/index.ts': "import type { X } from '@docketship/core'\nexport type Y = X\n",
        'packages/core/src/index.ts': 'export type X = string\n',
      })
      const result = await lint(root, ['--no-baseline'])
      expect(result.code).toBe(1)
      expect(result.stdout).toMatch(/\[contracts-isolated\] .*packages\/core\/src\/index\.ts/)
    })
  })

  describe('markdown-isolated', () => {
    it('fails a markdown file that imports an internal file outside packages/markdown', async () => {
      const root = project({
        'packages/markdown/src/index.ts': "import { SELECTED } from '../../../src/model-select/types.js'\nexport const A = SELECTED\n",
        'src/model-select/types.ts': 'export const SELECTED = 1\n',
      })
      const result = await lint(root, ['--no-baseline'])
      expect(result.code).toBe(1)
      expect(lines(result.stdout)).toEqual([expect.stringMatching(/^packages\/markdown\/src\/index\.ts:1:1 \[markdown-isolated\] .*src\/model-select\/types\.ts/)])
    })

    it('passes a markdown file that imports its own files and an external package', async () => {
      const root = project({
        'packages/markdown/src/index.ts': "import { Marked } from 'marked'\nimport { B } from './b.ts'\nexport const A = [Marked, B]\n",
        'packages/markdown/src/b.ts': 'export const B = 1\n',
      })
      const result = await lint(root, ['--no-baseline'])
      expect(result.stdout).toBe('')
      expect(result.code).toBe(0)
    })
  })

  describe('core-purity', () => {
    it('fails src/core and packages/core imports of the hub, the agent, the page, the adapters and the rest of the forbidden set', async () => {
      const forbidden: Record<string, string> = {
        'packages/hub/src/h.ts': 'export const h = 1\n',
        'packages/agent/src/a.ts': 'export const a = 1\n',
        'src/page/p.ts': 'export const p = 1\n',
        'src/adapters/ad.ts': 'export const ad = 1\n',
        'src/cli/c.ts': 'export const c = 1\n',
        'src/frame/f.ts': 'export const f = 1\n',
        'src/sandbox/s.ts': 'export const s = 1\n',
        'src/onboard/o.ts': 'export const o = 1\n',
        'src/hooks/k.ts': 'export const k = 1\n',
        'src/producer/pr.ts': 'export const pr = 1\n',
        'src/config/config.ts': 'export const cfg = 1\n',
        'src/provider-profile.ts': 'export const pp = 1\n',
      }
      const root = project({
        ...forbidden,
        'src/core/bad.ts': [
          "import { h } from '../../packages/hub/src/h.js'",
          "import { a } from '../../packages/agent/src/a.js'",
          "import { p } from '../page/p.js'",
          "import { ad } from '../adapters/ad.js'",
          "import { c } from '../cli/c.js'",
          "import { f } from '../frame/f.js'",
          "import { s } from '../sandbox/s.js'",
          "import { o } from '../onboard/o.js'",
          "import { k } from '../hooks/k.js'",
          "import { pr } from '../producer/pr.js'",
          "import { cfg } from '../config/config.js'",
          "import { pp } from '../provider-profile.js'",
          'export const all = [h, a, p, ad, c, f, s, o, k, pr, cfg, pp]',
        ].join('\n'),
        'packages/core/src/bad.ts': "import { h } from '../../hub/src/h.js'\nexport const x = h\n",
      })
      const result = await lint(root, ['--no-baseline'])
      expect(result.code).toBe(1)
      const found = lines(result.stdout)
      expect(found.filter((line) => line.startsWith('src/core/bad.ts'))).toHaveLength(12)
      expect(found.filter((line) => line.startsWith('packages/core/src/bad.ts'))).toEqual([expect.stringMatching(/^packages\/core\/src\/bad\.ts:1:1 \[core-purity\] .*packages\/hub\/src\/h\.ts/)])
      for (const line of found) expect(line).toContain('[core-purity]')
    })

    it('counts a type-only import of a forbidden directory', async () => {
      const root = project({
        'packages/hub/src/types.ts': 'export interface Payload { rows: string[] }\n',
        'src/core/scene.ts': "import type { Payload } from '../../packages/hub/src/types.js'\nexport type Scene = { payload: Payload }\n",
      })
      const result = await lint(root, ['--no-baseline'])
      expect(result.code).toBe(1)
      expect(lines(result.stdout)).toEqual([expect.stringMatching(/^src\/core\/scene\.ts:1:1 \[core-purity\] .*packages\/hub\/src\/types\.ts/)])
    })

    it('fails a value import of a Node I/O module and passes a type-only import and node:path', async () => {
      const root = project({
        'src/core/io.ts': [
          "import { readFileSync } from 'node:fs'",
          "import fs from 'fs'",
          "import { execFile } from 'node:child_process'",
          "import { DatabaseSync } from 'node:sqlite'",
          "import { createServer } from 'node:http'",
          "import { connect } from 'node:net'",
          "import type { Stats } from 'node:fs'",
          "import { type Dirent } from 'node:fs'",
          "import { join } from 'node:path'",
          'export const all = [readFileSync, fs, execFile, DatabaseSync, createServer, connect, join] as const',
          'export type T = [Stats, Dirent]',
        ].join('\n'),
      })
      const result = await lint(root, ['--no-baseline'])
      expect(result.code).toBe(1)
      expect(lines(result.stdout)).toEqual([
        expect.stringMatching(/^src\/core\/io\.ts:1:1 \[core-purity\] .*node:fs/),
        expect.stringMatching(/^src\/core\/io\.ts:2:1 \[core-purity\] .*fs/),
        expect.stringMatching(/^src\/core\/io\.ts:3:1 \[core-purity\] .*node:child_process/),
        expect.stringMatching(/^src\/core\/io\.ts:4:1 \[core-purity\] .*node:sqlite/),
        expect.stringMatching(/^src\/core\/io\.ts:5:1 \[core-purity\] .*node:http/),
        expect.stringMatching(/^src\/core\/io\.ts:6:1 \[core-purity\] .*node:net/),
      ])
    })

    it('fails a dynamic import and an export-from of a forbidden module', async () => {
      const root = project({
        'src/hooks/k.ts': 'export const k = 1\n',
        'src/core/lazy.ts': "export const load = () => import('../hooks/k.js')\n",
        'src/core/reexport.ts': "export { k } from '../hooks/k.js'\n",
      })
      const result = await lint(root, ['--no-baseline'])
      expect(result.code).toBe(1)
      expect(lines(result.stdout)).toEqual([
        expect.stringMatching(/^src\/core\/lazy\.ts:1:\d+ \[core-purity\] .*src\/hooks\/k\.ts/),
        expect.stringMatching(/^src\/core\/reexport\.ts:1:1 \[core-purity\] .*src\/hooks\/k\.ts/),
      ])
    })

    it('lets packages/core reach src/ only through src/core, src/ports and src/util', async () => {
      const root = project({
        'src/core/model.ts': 'export type Model = string\n',
        'src/ports/clock.ts': 'export type Clock = () => number\n',
        'src/util/errors.ts': 'export const errorMessage = (e: unknown): string => String(e)\n',
        'src/state/store.ts': 'export type Store = string\n',
        'packages/core/src/ok.ts': "import type { Model } from '../../../src/core/model.js'\nimport type { Clock } from '../../../src/ports/clock.js'\nimport { errorMessage } from '../../../src/util/errors.js'\nexport const x = [errorMessage] as [unknown, Model?, Clock?]\n",
        'packages/core/src/bad.ts': "import type { Store } from '../../../src/state/store.js'\nexport type S = Store\n",
      })
      const result = await lint(root, ['--no-baseline'])
      expect(result.code).toBe(1)
      expect(lines(result.stdout)).toEqual([expect.stringMatching(/^packages\/core\/src\/bad\.ts:1:1 \[core-purity\] .*src\/state\/store\.ts/)])
    })

    it('lets src/core import packages/core and the contracts', async () => {
      const root = project({
        'packages/contracts/src/index.ts': 'export type Frame = { asOf: string }\n',
        'packages/core/src/rows.ts': 'export const rows = 1\n',
        'src/core/ok.ts': "import type { Frame } from '@docketship/contracts'\nimport { rows } from '../../packages/core/src/rows.js'\nexport const f = (x: Frame) => [x, rows]\n",
      })
      const result = await lint(root, ['--no-baseline'])
      expect(result.stdout).toBe('')
      expect(result.code).toBe(0)
    })
  })

  describe('page-values', () => {
    it('fails a runtime value from the hub, the agent, state, t3, launch and github-app, and passes a type import of them', async () => {
      const root = project({
        'packages/hub/src/h.ts': 'export const h = 1\nexport type H = number\n',
        'packages/agent/src/a.ts': 'export const a = 1\n',
        'src/state/s.ts': 'export const s = 1\n',
        'src/t3/t.ts': 'export const t = 1\n',
        'src/launch/l.ts': 'export const l = 1\n',
        'src/github-app/g.ts': 'export const g = 1\n',
        'src/page/bad.ts': [
          "import { h } from '../../packages/hub/src/h.js'",
          "import { a } from '../../packages/agent/src/a.js'",
          "import { s } from '../state/s.js'",
          "import { t } from '../t3/t.js'",
          "import { l } from '../launch/l.js'",
          "import { g } from '../github-app/g.js'",
          'export const all = [h, a, s, t, l, g]',
        ].join('\n'),
        'src/page/ok.ts': "import type { H } from '../../packages/hub/src/h.js'\nimport { type s as S } from '../state/s.js'\nexport type T = [H, typeof S]\n",
      })
      const result = await lint(root, ['--no-baseline'])
      expect(result.code).toBe(1)
      const found = lines(result.stdout)
      expect(found).toHaveLength(6)
      for (const line of found) expect(line).toMatch(/^src\/page\/bad\.ts:[1-6]:1 \[page-values\]/)
    })
  })

  describe('cross-unit-cycle', () => {
    it('fails a value-import cycle between src and packages/hub, naming the files', async () => {
      const root = project({
        'src/a.ts': "import { b } from '../packages/hub/src/b.js'\nexport const a = () => b\n",
        'packages/hub/src/b.ts': "import { a } from '../../../src/a.js'\nexport const b = () => a\n",
      })
      const result = await lint(root, ['--no-baseline'])
      expect(result.code).toBe(1)
      expect(lines(result.stdout)).toEqual([expect.stringMatching(/\[cross-unit-cycle\] value-import cycle across packages\/hub <-> src through 2 files: packages\/hub\/src\/b\.ts, src\/a\.ts$/)])
    })

    it('fails a three-file cycle that runs src -> hub -> agent -> src', async () => {
      const root = project({
        'src/a.ts': "import { b } from '../packages/hub/src/b.js'\nexport const a = () => b\n",
        'packages/hub/src/b.ts': "import { c } from '../../agent/src/c.js'\nexport const b = () => c\n",
        'packages/agent/src/c.ts': "import { a } from '../../../src/a.js'\nexport const c = () => a\n",
      })
      const result = await lint(root, ['--no-baseline'])
      expect(result.code).toBe(1)
      expect(result.stdout).toMatch(/\[cross-unit-cycle\] value-import cycle across packages\/agent <-> packages\/hub <-> src through 3 files/)
    })

    it('passes a cycle closed by a type-only import and a cycle closed by a dynamic import()', async () => {
      const root = project({
        'src/a.ts': "import { b } from '../packages/hub/src/b.js'\nexport const a = () => b\n",
        'packages/hub/src/b.ts': "import type { a } from '../../../src/a.js'\nexport const b = (x?: typeof a) => x\n",
        'src/c.ts': "import { d } from '../packages/hub/src/d.js'\nexport const c = () => d\n",
        'packages/hub/src/d.ts': "export const d = () => import('../../../src/c.js')\n",
      })
      const result = await lint(root, ['--no-baseline'])
      expect(result.stdout).toBe('')
      expect(result.code).toBe(0)
    })

    it('passes a value cycle inside one unit', async () => {
      const root = project({
        'src/a.ts': "import { b } from './b.js'\nexport const a = () => b\n",
        'src/b.ts': "import { a } from './a.js'\nexport const b = () => a\n",
      })
      const result = await lint(root, ['--no-baseline', '--src-root-cap', '2'])
      expect(result.stdout).toBe('')
      expect(result.code).toBe(0)
    })
  })

  describe('src-root-cap', () => {
    const files = { 'src/a.ts': 'export const a = 1\n', 'src/b.ts': 'export const b = 1\n', 'src/mod/c.ts': 'export const c = 1\n' }

    it('fails when src/ holds more root .ts files than the cap, and counts a folder file as no root file', async () => {
      const root = project(files)
      const result = await lint(root, ['--no-baseline', '--src-root-cap', '1'])
      expect(result.code).toBe(1)
      expect(lines(result.stdout)).toEqual(['src:1:1 [src-root-cap] src/ holds 2 root files, over the cap of 1; put new code in a module folder'])
    })

    it('passes at the cap', async () => {
      const root = project(files)
      const result = await lint(root, ['--no-baseline', '--src-root-cap', '2'])
      expect(result.stdout).toBe('')
      expect(result.code).toBe(0)
    })
  })

  it('--list prints one rule|file|target key per violation, for filling the baseline', async () => {
    const root = project({
      'src/hooks/k.ts': 'export const k = 1\n',
      'src/core/bad.ts': "import { k } from '../hooks/k.js'\nexport const x = k\n",
    })
    const result = await lint(root, ['--list'])
    expect(lines(result.stdout)).toEqual(['core-purity|src/core/bad.ts|src/hooks/k.ts'])
  })
})
