import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { recordingGit } from '../helpers/recording-git.js'
import { laneHoldFromRunner, updateLive, type LaneHold } from '../../launchd/update.js'
import { readUpdaterState } from '../../src/producer/common/updater-state.js'
import { realTmpDir } from '../helpers/tmp.js'

// #4912: the updater holds the build and the hub kickstart while a merge batch tests, up to the lane's test_timeout.
const SHA = 'a'.repeat(40)
const OLD = 'b'.repeat(40)
const T0 = Date.parse('2026-11-29T12:00:00Z')
const MIN = 60_000

function liveDirWith(builtSha: string): string {
  const live = realTmpDir('picker-update-batch-')
  mkdirSync(join(live, 'dist'), { recursive: true })
  writeFileSync(join(live, 'dist', '.built-sha'), `${builtSha}\n`)
  return live
}

const gitWith = (changed: string) =>
  recordingGit({
    'fetch origin develop': {},
    'rev-parse origin/develop': { stdout: `${SHA}\n` },
    'rev-parse HEAD': { stdout: `${OLD}\n` },
    [`checkout --detach --force ${SHA}`]: {},
    [`checkout --detach --force ${OLD}`]: {},
    [`diff --name-only --no-renames ${OLD} ${SHA}`]: { stdout: changed },
  })

const busy: LaneHold = { state: 'busy', batchId: 'batch-7', testTimeoutMs: 45 * MIN }
const builtShaOf = (liveDir: string): string => readFileSync(join(liveDir, 'dist', '.built-sha'), 'utf8').trim()
const opts = (liveDir: string, laneHold: () => LaneHold, now: () => number = () => T0) => ({ repo: '/repo', liveDir, build: 'true', quietMs: 0, now, laneHold })

describe('the updater holds a hub restart while a merge batch tests (#4912)', () => {
  it('records waiting, logs the batch id, and neither builds nor kickstarts while a batch is testing', () => {
    const liveDir = liveDirWith(OLD)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const git = gitWith('src/a.ts\n')

    const result = updateLive(git, opts(liveDir, () => busy))

    expect(result).toEqual({ status: 'waiting', sha: SHA })
    expect(readUpdaterState(liveDir)?.phase).toBe('waiting')
    expect(builtShaOf(liveDir)).toBe(OLD)
    expect(git.calls).not.toContain(`checkout --detach --force ${SHA}`)
    expect(log.mock.calls.flat().join('\n')).toContain('batch-7')
    log.mockRestore()
  })

  it('builds once no batch is testing', () => {
    const liveDir = liveDirWith(OLD)
    const result = updateLive(gitWith('src/a.ts\n'), opts(liveDir, () => ({ state: 'idle' })))
    expect(result).toEqual({ status: 'built', sha: SHA })
    expect(builtShaOf(liveDir)).toBe(SHA)
  })

  it('builds once the hold for a batch exceeds the lane test_timeout', () => {
    const liveDir = liveDirWith(OLD)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(updateLive(gitWith('src/a.ts\n'), opts(liveDir, () => busy)).status).toBe('waiting')

    const within = updateLive(gitWith('src/a.ts\n'), opts(liveDir, () => busy, () => T0 + 44 * MIN))
    expect(within.status).toBe('waiting')

    const past = updateLive(gitWith('src/a.ts\n'), opts(liveDir, () => busy, () => T0 + 46 * MIN))
    expect(past).toEqual({ status: 'built', sha: SHA })
    expect(builtShaOf(liveDir)).toBe(SHA)
    expect(existsSync(join(liveDir, '.updater-batch-hold'))).toBe(false)
    vi.restoreAllMocks()
  })

  it('builds as today when the lane cannot be read', () => {
    const liveDir = liveDirWith(OLD)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const result = updateLive(gitWith('src/a.ts\n'), opts(liveDir, () => ({ state: 'error', detail: 'connection refused' })))
    expect(result).toEqual({ status: 'built', sha: SHA })
    vi.restoreAllMocks()
  })

  it('does not hold a diff that touches only reqts, docs, tests or markdown', () => {
    const liveDir = liveDirWith(OLD)
    const result = updateLive(gitWith('reqts/a.md\ndocs/b.txt\n'), opts(liveDir, () => busy))
    expect(result).toEqual({ status: 'unchanged', sha: SHA })
  })
})

describe('laneHoldFromRunner (#4912)', () => {
  const view = (batches: Array<{ id: string; state: string }>, testTimeoutMs = 0) => JSON.stringify({ lanes: [{ repo: 'o/r', testTimeoutMs, batches }], workspace: null, repos: [] })

  it('reports busy for a testing, bisecting, green or landing batch, with the lane timeout or the 45 minute default', () => {
    expect(laneHoldFromRunner(() => view([{ id: 'b1', state: 'testing' }], 600_000))()).toEqual({ state: 'busy', batchId: 'b1', testTimeoutMs: 600_000 })
    expect(laneHoldFromRunner(() => view([{ id: 'b2', state: 'bisecting' }]))()).toEqual({ state: 'busy', batchId: 'b2', testTimeoutMs: 45 * MIN })
    expect(laneHoldFromRunner(() => view([{ id: 'b5', state: 'green' }]))()).toEqual({ state: 'busy', batchId: 'b5', testTimeoutMs: 45 * MIN })
    expect(laneHoldFromRunner(() => view([{ id: 'b6', state: 'landing' }]))()).toEqual({ state: 'busy', batchId: 'b6', testTimeoutMs: 45 * MIN })
  })

  it('reports idle when no batch tests, and error on a failed or unreadable read', () => {
    expect(laneHoldFromRunner(() => view([{ id: 'b3', state: 'forming' }]))()).toEqual({ state: 'idle' })
    expect(laneHoldFromRunner(() => { throw new Error('refused') })().state).toBe('error')
    expect(laneHoldFromRunner(() => 'not json')().state).toBe('error')
  })
})
