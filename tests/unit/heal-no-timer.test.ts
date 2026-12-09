// docketship#2610 (reqts/design-principles.md principle 0): the hub's self-heal modules run on events (a second record mark, a merged pull_request delivery, a repair that just ran, a claim call that found a stuck claim,
// a story close) or on one row's deadline (`merge-stalled`). None owns a timer.
// The one exception is `hub-resource` (phase H3): its sampler is armed through an injected `schedule` (so the module calls no timer itself), arms one jittered timer, and each pass samples
// the hub's own process and walks no subjects.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createHubResource, type ResourceProbe } from '../../packages/hub/src/hub-resource.ts'

const MODULES = [
  'packages/hub/src/heal.ts',
  'packages/hub/src/record-final.ts',
  'packages/hub/src/issue-stale.ts',
  'packages/hub/src/claim-stuck.ts',
  'packages/hub/src/merge-stalled.ts',
  'packages/hub/src/closed-with-open-pr.ts',
  'packages/hub/src/epic-closed-unverified.ts',
  // The per-row deadline takes its timer through `schedule`, so it names none itself.
  'packages/hub/src/row-deadlines.ts',
  'packages/hub/src/hub-resource.ts',
  'src/core/heal.ts',
]

const code = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')

describe('self-heal modules own no timer', () => {
  it.each(MODULES)('%s calls no setInterval, setTimeout or cron', (path) => {
    expect(code(path)).not.toMatch(/\b(setInterval|setTimeout|setImmediate|cron)\b/)
  })
})

describe('the hub-resource sampler', () => {
  it('imports no subject source: no store, ledger, records, mirror or GitHub reader', () => {
    const imports = [...code('packages/hub/src/hub-resource.ts').matchAll(/from '([^']+)'/g)].map((m) => m[1])
    expect(imports.filter((from) => /store|ledger|record|mirror|github|automation|rows/.test(from ?? ''))).toEqual([])
  })

  it('arms one timer, and one pass samples one process and runs no repair for a healthy process', async () => {
    const timers: number[] = []
    let fire: (() => void) | undefined
    const calls = { sample: 0, profile: 0, snapshot: 0, heal: 0 }
    const probe: ResourceProbe = {
      sample: () => {
        calls.sample += 1
        return { at: calls.sample * 30_000, cpuMicros: calls.sample * 30_000 * 10, heapUsed: 1, heapLimit: 100 }
      },
      profile: async () => {
        calls.profile += 1
        return { file: 'x', top: [] }
      },
      heapSnapshot: async () => {
        calls.snapshot += 1
        return { file: 'x' }
      },
    }
    const resource = createHubResource({
      probe,
      heal: { run: async () => (calls.heal += 1, 'repaired') },
      random: () => 0.5,
      schedule: (run, ms) => {
        timers.push(ms)
        fire = run
        return () => undefined
      },
      exit: () => undefined,
      log: () => undefined,
    })
    resource.start()
    resource.start()
    expect(timers).toHaveLength(1)
    fire?.()
    await new Promise((resolve) => setImmediate(resolve))
    expect(calls).toEqual({ sample: 1, profile: 0, snapshot: 0, heal: 0 })
    expect(timers).toHaveLength(2)
    resource.stop()
  })
})

describe('the one timer the self-heal checks use is a per-row deadline', () => {
  const code = readFileSync(new URL('../../packages/hub/src/serve.ts', import.meta.url), 'utf8').replace(/\/\/.*$/gm, '')

  it('serve.ts arms one setTimeout for each deadline and cancels it with clearTimeout', () => {
    const block = /createRowDeadlines\(\{[\s\S]*?\n    \}\),/.exec(code)?.[0] ?? ''
    expect(block).toMatch(/setTimeout\(fire/)
    expect(block).toMatch(/clearTimeout\(timer\)/)
    expect(block).not.toMatch(/setInterval/)
  })

  it('merge-stalled registers deadlines from the rows a pass derived, not from a scan of its own', () => {
    expect(code).toMatch(/onRows: \(rows\) => \{[\s\S]*?mergeStalled\.sync\(rows\)/)
  })
})
