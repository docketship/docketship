import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const HUB = new URL('../../../packages/hub/', import.meta.url).pathname

/** Every file under packages/hub except installed dependencies. */
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules') return []
    const full = join(dir, entry.name)
    return entry.isDirectory() ? files(full) : [full]
  })

/** An import, require or dynamic import of `hono`, one of its subpaths, or any `@hono/*` package. */
const HONO_IMPORT = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"](?:hono|@hono\/[^'"]+)(?:\/[^'"]*)?['"]/

describe('hub framework guard', () => {
  it('the pattern catches hono, its subpaths and @hono packages', () => {
    for (const line of ["import { Hono } from 'hono'", "import { cors } from 'hono/cors'", "import { serve } from '@hono/node-server'", "const h = require('hono')", "await import('@hono/zod-validator')"]) {
      expect(HONO_IMPORT.test(line), line).toBe(true)
    }
    expect(HONO_IMPORT.test("import { x } from 'honorable'")).toBe(false)
  })

  it('no file under packages/hub imports hono', () => {
    const sources = files(HUB).filter((file) => /\.(ts|tsx|js|mjs|cjs|json)$/.test(file) && !file.endsWith('package.json'))
    expect(sources.length).toBeGreaterThan(0)
    const offenders = sources.filter((file) => HONO_IMPORT.test(readFileSync(file, 'utf8')))
    expect(offenders).toEqual([])
    const manifest = JSON.parse(readFileSync(join(HUB, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>
    const declared = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap((field) => Object.keys(manifest[field] ?? {}))
    expect(declared.filter((name) => name === 'hono' || name.startsWith('@hono/'))).toEqual([])
  })
})
