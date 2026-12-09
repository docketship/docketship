import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const PACKAGES = new URL('../../../packages/', import.meta.url).pathname

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules') return []
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return /\.(ts|tsx)$/.test(name) ? [path] : []
  })
}

describe('packages/ does not import from src/sync/', () => {
  it('has no import or export specifier that points into src/sync/', () => {
    const offenders = sourceFiles(PACKAGES).flatMap((file) => {
      const text = readFileSync(file, 'utf8')
      const specs = [...text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1] ?? '')
      return specs.filter((s) => /(^|\/)src\/sync\//.test(s)).map((s) => `${file.slice(PACKAGES.length)}: ${s}`)
    })
    expect(offenders).toEqual([])
  })
})
