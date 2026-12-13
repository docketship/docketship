import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parseAllow } from '../../scripts/leak-scan.ts'
import { parseDenylist } from '../../src/core/leak-denylist.ts'

const SKIP = new Set(['node_modules', 'dist', '.git', '.worktrees'])

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(full)
    else if (entry.isFile()) yield full
  }
}

/** True when the text holds a term, by the rule `scripts/leak-scan.ts` and `scripts/git-leak-guard.ts` apply: the lowercased text contains the lowercased needle. */
function holdsTerm(text: string, needles: readonly string[]): boolean {
  const lower = text.toLowerCase()
  return needles.some((needle) => lower.includes(needle))
}

/** The sorted, root-relative paths of text files under `dirs` that hold any term of the denylist text. */
function filesHoldingTerms(root: string, dirs: readonly string[], denylistText: string): string[] {
  const needles = parseDenylist(denylistText).map((entry) => entry.needle)
  const paths: string[] = []
  for (const dir of dirs) {
    let files: string[]
    try {
      files = [...walk(join(root, dir))]
    } catch {
      continue
    }
    for (const file of files) {
      const buf = readFileSync(file)
      if (buf.subarray(0, 8000).includes(0)) continue
      if (holdsTerm(buf.toString('utf8'), needles)) paths.push(relative(root, file).split('\\').join('/'))
    }
  }
  return paths.sort()
}

/** The files under `dirs` that hold a denylist term and that `.leak-allow` does not list under the `denylist` rule. */
export function unlistedDenylistFiles(root: string, dirs: readonly string[], denylistText: string, allowText: string): string[] {
  const allowed = new Set([...parseAllow(allowText)].filter((key) => key.split('\0')[1] === 'denylist').map((key) => key.split('\0')[0] as string))
  return filesHoldingTerms(root, dirs, denylistText).filter((path) => !allowed.has(path))
}
