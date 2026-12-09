// #2061: only `hub serve` loads the live wiring. The built hub chunk reaches the Redis, relay and policy modules through a dynamic import,
// so sandbox, get, call, gh, and gh-token start without loading them.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { builtCliPath } from '../../helpers/built-cli.js'

const LIVE_MARKERS = ['unsupported state store scheme', 'relay: no usable session at', 'is not 0, <n>h or <n>d']

/** The files a chunk loads before it runs: its static `import ... from` and `import '...'` statements, followed transitively. A dynamic `import(...)` is not one. The bundle has no whitespace (#3340), so `import{a}from"./x.js"` counts. */
function staticClosure(dir: string, entry: string): Set<string> {
  const seen = new Set<string>()
  const visit = (file: string): void => {
    if (seen.has(file)) return
    seen.add(file)
    const text = readFileSync(join(dir, file), 'utf8')
    for (const match of text.matchAll(/(?:^|[;\n}])\s*(?:import|export)(?:\s|[{*])[^'"()]*?from\s*["']\.\/([^"']+)["']|(?:^|[;\n}])\s*import\s*["']\.\/([^"']+)["']/g)) visit(match[1] ?? match[2] ?? '')
  }
  visit(entry)
  return seen
}

describe('hub CLI lazy load (#2061)', () => {
  it('keeps the live-serve wiring out of the static imports of the hub chunk, and loads it with a dynamic import', () => {
    const dir = dirname(builtCliPath())
    const chunks = readdirSync(dir).filter((name) => name.endsWith('.js'))
    const textOf = (name: string): string => readFileSync(join(dir, name), 'utf8')
    const hubChunk = chunks.find((name) => textOf(name).includes('hub sandbox up'))
    const liveChunk = chunks.find((name) => name.startsWith('serve-live-'))
    expect(hubChunk).toBeDefined()
    expect(liveChunk).toBeDefined()
    if (hubChunk === undefined || liveChunk === undefined) return
    expect(textOf(hubChunk)).toMatch(new RegExp(`import\\(\\s*["']\\./${liveChunk.replace('.', '\\.')}["']`))
    const closure = staticClosure(dir, hubChunk)
    expect(closure.has(liveChunk)).toBe(false)
    for (const marker of LIVE_MARKERS) {
      expect([...closure].filter((name) => textOf(name).includes(marker))).toEqual([])
      expect([...staticClosure(dir, liveChunk)].some((name) => textOf(name).includes(marker))).toBe(true)
    }
  })
})
