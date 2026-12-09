import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

// `from 'x'` (import and export-from), `import 'x'` and `import('x')`.
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g

const isFile = (path: string): boolean => existsSync(path) && statSync(path).isFile()

/** The source file a relative specifier names, or null for a package, a `node:` module or a file that does not exist. */
function resolveSpecifier(root: string, from: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null
  const base = join(root, dirname(from), specifier)
  const stem = base.replace(/\.(?:js|jsx|mjs)$/, '')
  const candidates = [base, `${stem}.ts`, `${stem}.tsx`, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]
  const found = candidates.find(isFile)
  return found === undefined ? null : relative(root, found)
}

/**
 * The first import chain, entry first, from `entry` to a file `isForbidden` accepts, or null when no file the entry reaches is forbidden.
 * Static imports, re-exports and dynamic `import()` all count. Paths are relative to `root`; the search is breadth-first, so the chain is a shortest one.
 */
export function findImportChain(root: string, entry: string, isForbidden: (file: string) => boolean): string[] | null {
  const parents = new Map<string, string | null>([[entry, null]])
  const queue = [entry]
  const chainTo = (file: string): string[] => {
    const chain: string[] = []
    for (let at: string | null | undefined = file; at !== null && at !== undefined; at = parents.get(at)) chain.unshift(at)
    return chain
  }
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (isForbidden(next)) return chainTo(next)
    const source = readFileSync(join(root, next), 'utf8')
    for (const match of source.matchAll(SPECIFIER)) {
      const target = resolveSpecifier(root, next, match[1] ?? '')
      if (target === null || parents.has(target)) continue
      parents.set(target, next)
      queue.push(target)
    }
  }
  return null
}
