import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { parseAllow } from '../../scripts/leak-scan.ts'
import { DENYLIST_HOME_PATH } from '../../src/core/leak-denylist.ts'
import { unlistedDenylistFiles } from '../helpers/leak-allow-gaps.ts'

// docketship#3293, docketship#31: `grep -rIil James src packages hooks` (any letter case, as the local denylist matches) lists only files in `.leak-allow`, and `.leak-allow` lists no file that no longer names James.
const root = fileURLToPath(new URL('../../', import.meta.url))
const SKIP = new Set(['node_modules', 'dist', '.git', '.worktrees'])

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(full)
    else if (entry.isFile()) yield full
  }
}

const namesJames = (path: string): boolean => {
  const buf = readFileSync(path)
  return !buf.subarray(0, 8000).includes(0) && buf.toString('utf8').toLowerCase().includes('james')
}

const files = ['src', 'packages', 'hooks'].flatMap((dir) => [...walk(join(root, dir))]).filter(namesJames).map((f) => relative(root, f).split('\\').join('/')).sort()
// Only `denylist` entries name the owner; other rules (a tailnet shape, a placeholder URL) accept files that never say James.
const allowed = [...parseAllow(readFileSync(join(root, '.leak-allow'), 'utf8'))].filter((key) => key.split('\0')[1] === 'denylist').map((key) => key.split('\0')[0] as string).sort()

describe('docketship#3293: files that name James are in .leak-allow', () => {
  it('lists every file under src, packages and hooks that names James', () => {
    expect(files.filter((f) => !allowed.includes(f))).toEqual([])
  })
  it('lists no file that no longer names James', () => {
    expect(allowed.filter((f) => !files.includes(f))).toEqual([])
  })
  it('names no file in hooks, whose text says "the owner"', () => {
    expect(files.filter((f) => f.startsWith('hooks/'))).toEqual([])
  })
  it('names James in no brief template (.md) outside the `James:` Done-when tag', () => {
    for (const file of files.filter((f) => f.startsWith('src/templates/') && f.endsWith('.md'))) {
      const text = readFileSync(join(root, file), 'utf8').replaceAll('`James:`', '')
      expect(text, file).not.toContain('James')
    }
  })
})

// docketship#35: the guard blocks a commit on any term of the local denylist, so the test reads every term, not the one word above.
const SCAN_DIRS = ['src', 'packages']
const tempRoots: string[] = []
afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'owner-leak-allow-'))
  tempRoots.push(dir)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  return dir
}

describe('docketship#35: the allow-list test reads every term of a denylist', () => {
  // Fake terms: none contains `james`, and none is a real denylist term.
  const denylist = '# a comment\nzebracorn\n\n  Quokkaville  \nwombatlane\n'
  const files = {
    'src/core/holds-one.ts': '// the zebracorn herd\n',
    'src/core/holds-upper.ts': 'const x = "QUOKKAVILLE"\n',
    'packages/hub/src/holds-last.ts': 'wombatlane\n',
    'packages/hub/src/clean.ts': 'export const a = 1\n',
    'hooks/outside.sh': 'zebracorn\n',
  }

  it('fails naming each file under src and packages that holds a term the allow-list lacks', () => {
    const root = tempTree(files)
    expect(unlistedDenylistFiles(root, SCAN_DIRS, denylist, '')).toEqual([
      'packages/hub/src/holds-last.ts',
      'src/core/holds-one.ts',
      'src/core/holds-upper.ts',
    ])
  })

  it('passes once .leak-allow lists each file under the denylist rule', () => {
    const root = tempTree(files)
    const allow = ['packages/hub/src/holds-last.ts', 'src/core/holds-one.ts', 'src/core/holds-upper.ts'].map((p) => `${p} denylist fixture`).join('\n')
    expect(unlistedDenylistFiles(root, SCAN_DIRS, denylist, allow)).toEqual([])
  })

  it('does not count an entry under another rule id', () => {
    const root = tempTree(files)
    expect(unlistedDenylistFiles(root, SCAN_DIRS, denylist, 'src/core/holds-one.ts email fixture')).toContain('src/core/holds-one.ts')
  })

  it('ignores comment lines and blank lines of the denylist, as parseDenylist does', () => {
    const root = tempTree({ 'src/a.ts': '// a comment\n' })
    expect(unlistedDenylistFiles(root, SCAN_DIRS, denylist, '')).toEqual([])
  })
})

const localDenylist = process.env.DOCKETSHIP_LEAK_DENYLIST ?? join(homedir(), DENYLIST_HOME_PATH)
const hasLocalDenylist = existsSync(localDenylist)

describe.skipIf(!hasLocalDenylist)('docketship#35: .leak-allow covers every term of the local denylist', () => {
  it('lists every file under src and packages that holds a local denylist term', () => {
    expect(unlistedDenylistFiles(root, SCAN_DIRS, readFileSync(localDenylist, 'utf8'), readFileSync(join(root, '.leak-allow'), 'utf8'))).toEqual([])
  })
})
if (!hasLocalDenylist) console.warn(`owner-leak-allow: skipping the local-denylist check, no file at ${localDenylist}`)
