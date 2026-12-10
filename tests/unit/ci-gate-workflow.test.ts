// Pins the `gate` rollup job in `.github/workflows/ci.yml`, which `launchd/update.ts` queries (`check_name=gate`) before deploying a develop commit.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const ROOT = join(fileURLToPath(new URL('../..', import.meta.url)))
const workflow = parse(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')) as {
  jobs?: Record<string, { name?: string; needs?: string[] | string; if?: string }>
}

describe('.github/workflows/ci.yml gate rollup job', () => {
  it('defines a gate job that requires both leak-scan and check', () => {
    const gate = workflow.jobs?.gate
    expect(gate).toBeDefined()
    expect(gate?.name ?? 'gate').toBe('gate')
    const needs = Array.isArray(gate?.needs) ? gate.needs : [gate?.needs]
    expect([...needs].sort()).toEqual(['check', 'leak-scan'])
  })
})
