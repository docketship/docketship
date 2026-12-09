import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { DriveSnapshot } from '../../src/sandbox/drive-snapshot.js'
import { createJourneyHost, type JourneyHostIo } from '../../src/verify/journey-run.js'

// docketship#953: the feed's journey host. A fake checkout holds a feature map; the build and the page read are fakes.
const SHA = 'd'.repeat(40)
const FEATURE = '# F\n\n## Journeys\n\n- rows-render: rows >= 1\n'

const snapshot = (rows: number): DriveSnapshot => ({ rows: Array.from({ length: rows }, () => ({ section: 'ready', actions: [] })), banners: [] }) as unknown as DriveSnapshot

function host(over: Partial<JourneyHostIo> & { rows?: number } = {}) {
  const calls: string[] = []
  const dir = mkdtempSync(join(tmpdir(), 'journey-run-test-'))
  mkdirSync(join(dir, 'verify', 'features'), { recursive: true })
  writeFileSync(join(dir, 'verify', 'features', 'start-thread.md'), FEATURE)
  let clock = 1000
  const io: JourneyHostIo = {
    checkoutAt: async (sha) => (calls.push(`checkout ${sha}`), { dir, cleanup: async () => void calls.push('cleanup') }),
    nodeBinDir: () => null,
    pathExists: () => false,
    build: async () => void (calls.push('build'), (clock += 300)),
    page: async () => (calls.push('page'), (clock += 50), snapshot(over.rows ?? 2)),
    now: () => clock,
    ...over,
  }
  return { io, calls, done: () => rmSync(dir, { recursive: true, force: true }) }
}

/** One run on a fresh host, closed after it, as a one-off run would be. */
async function runJourneyAt(request: { ref: string; sha: string }, io: JourneyHostIo) {
  const journeyHost = createJourneyHost(io)
  try {
    return await journeyHost.run(request)
  } finally {
    await journeyHost.close()
  }
}

describe('createJourneyHost (#953, #1663)', () => {
  it('builds the sha, reads the page and times the build and the journey apart', async () => {
    const h = host()
    const out = await runJourneyAt({ ref: 'start-thread/rows-render', sha: SHA }, h.io)
    h.done()
    expect(out).toEqual({ kind: 'result', ref: 'start-thread/rows-render', sha: SHA, ok: true, detail: 'rows >= 1', ms: 50, buildMs: 300 })
    expect(h.calls).toEqual([`checkout ${SHA}`, 'build', 'page', 'cleanup'])
  })

  it('reports a failing check as ok false with the check in the detail', async () => {
    const h = host({ rows: 0 })
    const out = await runJourneyAt({ ref: 'start-thread/rows-render', sha: SHA }, h.io)
    h.done()
    expect(out).toMatchObject({ kind: 'result', ok: false, detail: 'rows >= 1: the page lists 0 rows' })
  })

  it('answers unknown-ref before it builds when the feature map at the sha has no such journey', async () => {
    const h = host()
    const out = await runJourneyAt({ ref: 'start-thread/nope', sha: SHA }, h.io)
    h.done()
    expect(out).toEqual({ kind: 'unknown-ref', detail: 'the feature map at dddddddd has no journey start-thread/nope' })
    expect(h.calls).toEqual([`checkout ${SHA}`, 'cleanup'])
  })

  it('removes the checkout when the build throws', async () => {
    const h = host({ build: async () => { throw new Error('pnpm build exited 1') } })
    await expect(runJourneyAt({ ref: 'start-thread/rows-render', sha: SHA }, h.io)).rejects.toThrow('pnpm build exited 1')
    h.done()
    expect(h.calls).toEqual([`checkout ${SHA}`, 'cleanup'])
  })

  it('builds again on the next request when the first build threw, in the checkout it already holds', async () => {
    let attempts = 0
    const h = host({ build: async () => { attempts += 1; if (attempts === 1) throw new Error('pnpm build exited 1') } })
    const journeyHost = createJourneyHost(h.io)
    await expect(journeyHost.run({ ref: 'start-thread/rows-render', sha: SHA })).rejects.toThrow('pnpm build exited 1')
    await expect(journeyHost.run({ ref: 'start-thread/rows-render', sha: SHA })).resolves.toMatchObject({ kind: 'result', ok: true })
    await journeyHost.close()
    h.done()
    expect(attempts).toBe(2)
    expect(h.calls.filter((c) => c.startsWith('checkout'))).toHaveLength(1)
  })

  it('checks out again for a sha whose checkout failed', async () => {
    let tries = 0
    const h = host({ checkoutAt: async () => { tries += 1; throw new Error('merge commit is not on the remote yet') } })
    const journeyHost = createJourneyHost(h.io)
    await expect(journeyHost.run({ ref: 'start-thread/rows-render', sha: SHA })).rejects.toThrow('not on the remote')
    await expect(journeyHost.run({ ref: 'start-thread/rows-render', sha: SHA })).rejects.toThrow('not on the remote')
    await journeyHost.close()
    h.done()
    expect(tries).toBe(2)
  })
})
