// docketship#3340: V8 keeps the source text of every loaded module on the heap, 10.2 MB on the live hub (script `source` strings in the 2026-11-16 snapshot, docketship#2744). `minifyModuleSource` is the esbuild
// option tsup.config.ts passes so each chunk drops its indentation and newlines; identifiers stay as they are.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { transformSync, type TransformOptions } from 'esbuild'
import { describe, expect, it } from 'vitest'
import { minifyModuleSource } from '../../src/build-minify.ts'

const ROOT = join(import.meta.dirname, '..', '..')
// A real, comment-heavy module of the hub, run through the same esbuild as the bundle.
const SOURCE = readFileSync(join(ROOT, 'packages', 'hub', 'src', 'rows-service.ts'), 'utf8')

const bytesOf = (options: TransformOptions): number => Buffer.byteLength(transformSync(SOURCE, { loader: 'ts', format: 'esm', target: 'node22', ...options }).code)

describe('minifyModuleSource', () => {
  it('shrinks a hub module by at least 15% and keeps every identifier', () => {
    const plain: TransformOptions = {}
    const minified: TransformOptions = {}
    minifyModuleSource(minified)

    const freed = bytesOf(plain) - bytesOf(minified)

    expect(freed, `freed ${freed} B of ${bytesOf(plain)} B`).toBeGreaterThan(bytesOf(plain) * 0.15)
    expect(minified.minifyIdentifiers).not.toBe(true)
    expect(minified.minifySyntax).not.toBe(true)
    expect(transformSync(SOURCE, { loader: 'ts', format: 'esm', ...minified }).code).toContain('coreRows')
  })

  it('keeps the function names a stack trace prints', () => {
    const minified: TransformOptions = {}
    minifyModuleSource(minified)

    const code = transformSync('export function namedHolder() { return new Error("x").stack }', { loader: 'ts', format: 'esm', ...minified }).code

    expect(code).toContain('namedHolder')
  })
})
