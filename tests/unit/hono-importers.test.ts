// docketship#4114: `docs/architecture/topology.md` names every file that may import Hono. This guard fails when a file outside that list imports it, and when a listed file stops.
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = join(import.meta.dirname, '..', '..')
const ALLOWED = ['relay/src/index.ts', 'src/frame/probe.ts', 'src/frame/serve.ts']
/** Installed and built output: neither is source this repo writes. */
const SKIPPED = new Set(['node_modules', 'dist', '.wrangler'])

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (SKIPPED.has(entry.name)) return []
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return sources(full)
    return /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) ? [full] : []
  })

/** An import, require or dynamic import of `hono`, one of its subpaths, or any `@hono/*` package. */
const HONO_IMPORT = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"](?:hono|@hono\/[^'"]+)(?:\/[^'"]*)?['"]/

describe('Hono importers (#4114)', () => {
  it('only the relay Worker and the wall frame import Hono', () => {
    const importers = ['src', 'packages', 'relay']
      .flatMap((dir) => sources(join(REPO_ROOT, dir)))
      .filter((file) => HONO_IMPORT.test(readFileSync(file, 'utf8')))
      .map((file) => relative(REPO_ROOT, file))
      .sort()
    expect(importers).toEqual(ALLOWED)
  })

  it('the topology.md Hono bullet names each allowed file', () => {
    const doc = readFileSync(join(REPO_ROOT, 'docs', 'architecture', 'topology.md'), 'utf8')
    const bullet = doc.split('\n').find((line) => line.startsWith('- **Feathers builds the hub.**')) ?? ''
    expect(ALLOWED.filter((file) => !bullet.includes(`\`${file}\``))).toEqual([])
  })
})
