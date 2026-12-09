// docketship#2610 phase H3: the real process probe behind `hub-resource`. It reads `process.cpuUsage()` and `v8.getHeapStatistics()`, captures a CPU profile with an in-process `node:inspector` session,
// names the top functions by self time, and keeps at most 5 files in the state dir's `heal/` folder. The heap snapshot writer is a stub (a real snapshot of the test worker is slow and large).
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createHeapReader, createProcessProbe, longestBusyRun, topFunctions, type CpuProfile } from '../../packages/hub/src/hub-resource-live.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-resource-'))
  dirs.push(dir)
  return dir
}

/** Burns CPU on this thread for `ms` inside `hot`, so the profiler sees a function with self time. */
function hotFunctionForTest(ms: number): number {
  const end = performance.now() + ms
  let n = 0
  while (performance.now() < end) n += Math.sqrt(n + 1)
  return n
}

describe('topFunctions', () => {
  const profile: CpuProfile = {
    nodes: [
      { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 } },
      { id: 2, callFrame: { functionName: 'hotLoop', url: 'file:///app/rows.ts', lineNumber: 9 } },
      { id: 3, callFrame: { functionName: '', url: 'file:///app/json.ts', lineNumber: 2 } },
      { id: 4, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 } },
    ],
    samples: [2, 2, 3, 4, 4, 4, 2],
    timeDeltas: [1000, 2000, 500, 9000, 9000, 9000, 1500],
  }

  it('sums self time per function, sorts it descending, names an anonymous function by file and line, and leaves out idle time', () => {
    expect(topFunctions(profile, 10)).toEqual([
      { name: 'hotLoop (rows.ts:10)', selfMs: 4.5 },
      { name: '(anonymous) (json.ts:3)', selfMs: 0.5 },
    ])
  })

  it('keeps the n hottest', () => {
    expect(topFunctions(profile, 1)).toEqual([{ name: 'hotLoop (rows.ts:10)', selfMs: 4.5 }])
  })
})

describe('longestBusyRun', () => {
  // A freeze is one unbroken run of samples outside `(idle)`; the run's own self times name what blocked the loop.
  const profile: CpuProfile = {
    nodes: [
      { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 } },
      { id: 2, callFrame: { functionName: 'hotLoop', url: 'file:///app/rows.ts', lineNumber: 9 } },
      { id: 3, callFrame: { functionName: '(garbage collector)', url: '', lineNumber: -1 } },
      { id: 4, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 } },
    ],
    samples: [2, 4, 2, 2, 3, 4, 2],
    timeDeltas: [1000, 9000, 2000, 3000, 500, 9000, 1500],
  }

  it('measures the longest run of samples outside (idle), counts garbage collection as busy, and names the run\'s hottest functions', () => {
    expect(longestBusyRun(profile, 10)).toEqual({ ms: 5.5, top: [{ name: 'hotLoop (rows.ts:10)', selfMs: 5 }, { name: '(garbage collector)', selfMs: 0.5 }] })
  })

  it('keeps the n hottest functions of the run', () => {
    expect(longestBusyRun(profile, 1).top).toEqual([{ name: 'hotLoop (rows.ts:10)', selfMs: 5 }])
  })

  it('is zero with no functions for a profile that only idled', () => {
    expect(longestBusyRun({ ...profile, samples: [4, 4], timeDeltas: [1000, 1000] }, 10)).toEqual({ ms: 0, top: [] })
  })
})

describe('createProcessProbe', () => {
  it('samples CPU time, heap use and the heap cap from the running process', () => {
    const probe = createProcessProbe({ dir: tmp(), now: () => 1234 })
    const a = probe.sample()
    hotFunctionForTest(20)
    const b = probe.sample()
    expect(a.at).toBe(1234)
    expect(b.cpuMicros).toBeGreaterThan(a.cpuMicros)
    expect(a.heapUsed).toBeGreaterThan(0)
    expect(a.heapLimit).toBeGreaterThan(a.heapUsed)
  })

  it('writes a CPU profile in the heal folder and names the function that held the CPU', async () => {
    const dir = tmp()
    const probe = createProcessProbe({ dir, now: () => Date.parse('2026-11-09T12:00:00Z'), wait: async () => void hotFunctionForTest(60) })
    const result = await probe.profile(60)
    expect(result.file.startsWith(join(dir, 'heal'))).toBe(true)
    expect(result.file.endsWith('.cpuprofile')).toBe(true)
    expect(existsSync(result.file)).toBe(true)
    expect(JSON.parse(readFileSync(result.file, 'utf8')).nodes.length).toBeGreaterThan(0)
    expect(result.top.length).toBeGreaterThan(0)
    expect(result.top.length).toBeLessThanOrEqual(10)
    expect(result.top.map((f) => f.name).join('\n')).toContain('hotFunctionForTest')
    expect(result.top[0]?.selfMs).toBeGreaterThanOrEqual(result.top[result.top.length - 1]?.selfMs ?? 0)
    expect(result.longest?.ms ?? 0).toBeGreaterThan(0)
    expect((result.longest?.top ?? []).map((f) => f.name).join('\n')).toContain('hotFunctionForTest')
  })

  it('writes a heap snapshot through the injected writer into the heal folder', async () => {
    const dir = tmp()
    const probe = createProcessProbe({ dir, now: () => 1, writeHeapSnapshot: (file) => (writeFileSync(file, '{}'), file) })
    const { file } = await probe.heapSnapshot()
    expect(file.startsWith(join(dir, 'heal'))).toBe(true)
    expect(file.endsWith('.heapsnapshot')).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe('{}')
  })

  it('keeps at most 5 files in the heal folder, dropping the oldest of either kind', async () => {
    const dir = tmp()
    let clock = Date.parse('2026-11-09T12:00:00Z')
    const probe = createProcessProbe({ dir, now: () => (clock += 60_000), writeHeapSnapshot: (file) => (writeFileSync(file, '{}'), file), keep: 5 })
    const written: string[] = []
    for (let i = 0; i < 7; i++) {
      written.push((await probe.heapSnapshot()).file)
    }
    const left = readdirSync(join(dir, 'heal')).map((name) => join(dir, 'heal', name)).sort()
    expect(left).toHaveLength(5)
    expect(left).toEqual(written.slice(2).sort())
  })

  it('leaves files in the heal folder that are not its own', async () => {
    const dir = tmp()
    let clock = 0
    const probe = createProcessProbe({ dir, now: () => (clock += 1000), writeHeapSnapshot: (file) => (writeFileSync(file, '{}'), file), keep: 1 })
    await probe.heapSnapshot()
    writeFileSync(join(dir, 'heal', 'notes.txt'), 'keep me')
    await probe.heapSnapshot()
    expect(readdirSync(join(dir, 'heal')).includes('notes.txt')).toBe(true)
  })
})

describe('createHeapReader (docketship#3986)', () => {
  it('collects through the in-process inspector Session with no --expose-gc, so the heap read after it is smaller', async () => {
    const reader = createHeapReader()
    // 60 MB of short-lived objects, dropped before the read; no collection has had a reason to run yet.
    let garbage: unknown[] | undefined = Array.from({ length: 1_500_000 }, (_, i) => ({ i, a: [i], s: `s${i}` }))
    garbage = undefined
    const before = await reader.read(false)
    const after = await reader.read(true)
    expect(garbage).toBeUndefined()
    expect(after.heapUsedBytes).toBeLessThan(before.heapUsedBytes)
    expect(after.uptimeSeconds).toBeGreaterThanOrEqual(0)
    expect(after.heapTotalBytes).toBeGreaterThanOrEqual(after.heapUsedBytes)
    expect(after.rssBytes).toBeGreaterThan(0)
  })
})

// docketship#4360: the default last-resort collection runs in the hub process with no `--expose-gc` on its command line.
describe('createHeapReader last-resort collection (docketship#4360)', () => {
  it('runs one last-resort collection through the default and answers a non-negative collectMs', async () => {
    const reading = await createHeapReader().read('last-resort')
    expect(typeof reading.collectMs).toBe('number')
    expect(reading.collectMs).toBeGreaterThanOrEqual(0)
    expect(reading.heapUsedBytes).toBeGreaterThan(0)
  })

  it('leaves collectMs off a read with no collection and a plain collection', async () => {
    expect((await createHeapReader().read(false)).collectMs).toBeUndefined()
    expect((await createHeapReader({ collectGarbage: async () => {} }).read(true)).collectMs).toBeUndefined()
  })
})
