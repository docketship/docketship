// 2026-11-09: the relay was deployed by hand and drifted 11 days behind develop. Its last deploy (2026-10-29 18:46Z) predated
// sub_issues state capture (18:59Z), so every epic link reached the hub with no state and was dropped. .github/workflows/relay-deploy.yml
// now deploys it when a file it builds from changes on develop. This test keeps that trigger list complete: every `src/` file the
// relay imports, directly or through other `src/` files, must be under one of the workflow's push paths.
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '../..')
const WORKFLOW = join(ROOT, '.github/workflows/relay-deploy.yml')

/** The `paths:` globs under `on.push` in the workflow. */
function pushPaths(): string[] {
  const text = readFileSync(WORKFLOW, 'utf8')
  const block = /\n {4}paths:\n((?: {6}- .+\n)+)/.exec(text)
  if (block === null) throw new Error('relay-deploy.yml has no on.push.paths list')
  return [...block[1]!.matchAll(/ {6}- ['"]?([^'"\n]+)['"]?/g)].map((m) => m[1]!)
}

const matches = (glob: string, file: string): boolean => {
  const pattern = '^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*') + '$'
  return new RegExp(pattern).test(file)
}

/** Every repo file the relay's sources import outside relay/, following those files' own relative imports. */
function relayInputs(): string[] {
  const seen = new Set<string>()
  const queue = readdirSync(join(ROOT, 'relay/src')).filter((f) => f.endsWith('.ts')).map((f) => join(ROOT, 'relay/src', f))
  const outside: string[] = []
  while (queue.length > 0) {
    const file = queue.pop()!
    if (seen.has(file)) continue
    seen.add(file)
    for (const m of readFileSync(file, 'utf8').matchAll(/from '(\.{1,2}\/[^']+)'/g)) {
      const target = resolve(dirname(file), m[1]!).replace(/\.js$/, '.ts')
      if (!existsSync(target)) continue
      const rel = relative(ROOT, target)
      if (!rel.startsWith('relay/')) outside.push(rel)
      queue.push(target)
    }
  }
  return [...new Set(outside)].sort()
}

describe('relay deploy workflow', () => {
  it('deploys on a push to develop', () => {
    const text = readFileSync(WORKFLOW, 'utf8')
    expect(text).toMatch(/on:\n {2}push:\n {4}branches: \[develop\]/)
    expect(text).toContain('pnpm relay:deploy')
  })

  it('covers relay/** and every src file the relay builds from', () => {
    const paths = pushPaths()
    expect(paths).toContain('relay/**')
    const inputs = relayInputs()
    expect(inputs.length).toBeGreaterThan(0)
    expect(inputs.filter((file) => !paths.some((glob) => matches(glob, file)))).toEqual([])
  })
})
