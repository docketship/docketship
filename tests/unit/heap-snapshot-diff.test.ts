// docketship#3340: `scripts/heap-snapshot-diff.ts` is the command behind the story's first Done-when item. It reads two V8 heap snapshots (the live hub's and a replica's) and lists the holders that only the live process has.
// Each snapshot here comes from a real child `node` that writes its own heap snapshot, so the file format is V8's, not a hand-built fixture.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { tmpDir } from '../helpers/tmp.ts'

const SCRIPT = join(import.meta.dirname, '..', '..', 'scripts', 'heap-snapshot-diff.ts')

/** Runs `setup` in a fresh `node` and returns the path of the heap snapshot that process wrote afterwards. */
function snapshotOf(dir: string, name: string, setup: string): string {
  const file = join(dir, name)
  const child = spawnSync(process.execPath, ['-e', `${setup}\nrequire('node:v8').writeHeapSnapshot(${JSON.stringify(file)})`], { encoding: 'utf8' })
  expect(child.status, child.stderr).toBe(0)
  return file
}

const run = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', SCRIPT, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

interface Holder {
  path: string
  liveBytes: number
  replicaBytes: number
  deltaBytes: number
  liveOnly: boolean
}

const LIVE_ONLY_HOLDER = `globalThis.liveOnlyHolder = Array.from({ length: 4000 }, (_, i) => ({ id: i, text: 'issue body '.repeat(10) + i }))`
const SHARED_HOLDER = `globalThis.sharedHolder = Array.from({ length: 4000 }, (_, i) => ({ id: i, text: 'pr body '.repeat(10) + i }))`

describe('heap-snapshot-diff', () => {
  it('names the holder only the live snapshot has, with its bytes, and exits 0', () => {
    const dir = tmpDir('heap-diff-')
    const live = snapshotOf(dir, 'live.heapsnapshot', `${SHARED_HOLDER}\n${LIVE_ONLY_HOLDER}`)
    const replica = snapshotOf(dir, 'replica.heapsnapshot', SHARED_HOLDER)

    const result = run(live, replica, '--json')

    expect(result.status, result.stderr).toBe(0)
    const holders = (JSON.parse(result.stdout) as { holders: Holder[] }).holders
    const liveOnly = holders.find((h) => h.path.includes('liveOnlyHolder'))
    expect(liveOnly, holders.map((h) => h.path).join('\n')).toBeDefined()
    expect(liveOnly!.replicaBytes).toBe(0)
    expect(liveOnly!.liveBytes).toBeGreaterThan(400_000)
    expect(liveOnly!.deltaBytes).toBe(liveOnly!.liveBytes)
    expect(holders.filter((h) => h.path.includes('sharedHolder') && h.liveOnly)).toEqual([])
  })

  it('prints the live-only holder as text with its sizes', () => {
    const dir = tmpDir('heap-diff-')
    const live = snapshotOf(dir, 'live.heapsnapshot', LIVE_ONLY_HOLDER)
    const replica = snapshotOf(dir, 'replica.heapsnapshot', '')

    const result = run(live, replica)

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toMatch(/live-only.*liveOnlyHolder/)
    expect(result.stdout).toMatch(/by constructor/i)
  })

  it('exits 2 and names the file when a snapshot is missing', () => {
    const result = run('/nonexistent/live.heapsnapshot', '/nonexistent/replica.heapsnapshot')

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('/nonexistent/live.heapsnapshot')
  })
})
