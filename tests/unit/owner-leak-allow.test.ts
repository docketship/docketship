import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseAllow } from '../../scripts/leak-scan.ts'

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
