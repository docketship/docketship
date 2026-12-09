import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { recordingGit } from '../helpers/recording-git.js'
import { ciGateFromRunner, parseGateCheckRuns, updateLive, type CiGate } from '../../launchd/update.js'
import { readUpdaterState, UPDATER_STATE_FILE } from '../../src/producer/common/updater-state.js'
import { realTmpDir } from '../helpers/tmp.js'

const SHA = 'a'.repeat(40)
const OLD = 'b'.repeat(40)
const T0 = Date.parse('2026-11-20T12:00:00Z')
const MIN = 60_000

function liveDirWith(builtSha: string): string {
  const live = realTmpDir('picker-update-ci-')
  mkdirSync(join(live, 'dist'), { recursive: true })
  writeFileSync(join(live, 'dist', '.built-sha'), `${builtSha}\n`)
  return live
}

const gitAt = (sha: string) =>
  recordingGit({
    'fetch origin develop': {},
    'rev-parse origin/develop': { stdout: `${sha}\n` },
    'rev-parse HEAD': { stdout: `${OLD}\n` },
    [`checkout --detach --force ${sha}`]: {},
    [`checkout --detach --force ${OLD}`]: {},
    [`diff --name-only --no-renames ${OLD} ${sha}`]: { stdout: 'src/a.ts\n' },
  })

const base = (liveDir: string) => ({ repo: '/repo', liveDir, build: 'true', quietMs: 0, now: () => T0 })
const builtShaOf = (liveDir: string): string => readFileSync(join(liveDir, 'dist', '.built-sha'), 'utf8').trim()

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('the updater builds a develop sha only after its gate passed (docketship updater-green-ci)', () => {
  it('builds when the gate succeeded, and asks for the sha it is about to build', () => {
    const liveDir = liveDirWith(OLD)
    const asked: string[] = []
    const ciGate = (sha: string): CiGate => {
      asked.push(sha)
      return { state: 'success' }
    }

    expect(updateLive(gitAt(SHA), { ...base(liveDir), ciGate })).toEqual({ status: 'built', sha: SHA })
    expect(asked).toEqual([SHA])
    expect(builtShaOf(liveDir)).toBe(SHA)
  })

  it('returns waiting, builds nothing and names the sha and the CI state while the gate is pending', () => {
    const liveDir = liveDirWith(OLD)
    const git = gitAt(SHA)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    const result = updateLive(git, { ...base(liveDir), ciGate: () => ({ state: 'pending', detail: 'is in_progress' }) })

    expect(result).toEqual({ status: 'waiting', sha: SHA })
    expect(git.calls.some((call) => call.startsWith('checkout'))).toBe(false)
    expect(builtShaOf(liveDir)).toBe(OLD)
    expect(readUpdaterState(liveDir)).toMatchObject({ phase: 'waiting', target: SHA, live: OLD })
    expect(log.mock.calls.map((call) => String(call[0])).join('\n')).toContain(`${SHA}: CI gate is in_progress`)
  })

  it('keeps the waiting record\'s `at` and `since` across pending ticks, so the quiet period does not restart', () => {
    const liveDir = liveDirWith(OLD)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const pending = (): CiGate => ({ state: 'pending', detail: 'has no check run yet' })
    const quiet = { repo: '/repo', liveDir, build: 'true', quietMs: 5 * MIN, ciGate: pending }

    updateLive(gitAt(SHA), { ...quiet, now: () => T0 })
    const first = readUpdaterState(liveDir)
    // The quiet period is over; the gate is still pending on three later ticks.
    for (const minute of [6, 9, 12]) {
      expect(updateLive(gitAt(SHA), { ...quiet, now: () => T0 + minute * MIN }).status).toBe('waiting')
    }

    expect(readUpdaterState(liveDir)).toEqual(first)
    expect(first).toMatchObject({ phase: 'waiting', at: new Date(T0).toISOString() })
  })

  it('does not let the maximum wait build a sha whose gate has not passed', () => {
    const liveDir = liveDirWith(OLD)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    writeFileSync(join(liveDir, UPDATER_STATE_FILE), JSON.stringify({ phase: 'waiting', target: SHA, live: OLD, at: new Date(T0).toISOString() }))
    const opts = { repo: '/repo', liveDir, build: 'true', quietMs: 5 * MIN, maxWaitMs: 1 * MIN, now: () => T0 + 3 * MIN }

    // Without CI (the previous behavior), the maximum wait ends the quiet period at minute 3 and builds.
    expect(updateLive(gitAt(SHA), { ...opts, ciGate: null }).status).toBe('built')

    const pendingDir = liveDirWith(OLD)
    writeFileSync(join(pendingDir, UPDATER_STATE_FILE), JSON.stringify({ phase: 'waiting', target: SHA, live: OLD, at: new Date(T0).toISOString() }))
    const pending = updateLive(gitAt(SHA), { ...opts, liveDir: pendingDir, ciGate: () => ({ state: 'pending', detail: 'is queued' }) })
    expect(pending).toEqual({ status: 'waiting', sha: SHA })
    expect(builtShaOf(pendingDir)).toBe(OLD)
  })

  it('returns ci-red on a failed gate, keeps the current build, records phase ci-red and runs no checkout or build', () => {
    const liveDir = liveDirWith(OLD)
    const git = gitAt(SHA)
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})

    const result = updateLive(git, { ...base(liveDir), build: 'exit 1', ciGate: () => ({ state: 'red', detail: 'concluded failure' }) })

    expect(result).toEqual({ status: 'ci-red', sha: SHA })
    expect(git.calls.some((call) => call.startsWith('checkout'))).toBe(false)
    expect(builtShaOf(liveDir)).toBe(OLD)
    expect(readUpdaterState(liveDir)).toMatchObject({ phase: 'ci-red', target: SHA, live: OLD })
    expect(readUpdaterState(liveDir)?.error).toContain('gate concluded failure')
    expect(err.mock.calls.map((call) => String(call[0])).join('\n')).toContain(SHA)
  })

  it('logs a red sha as an error on the first tick only', () => {
    const liveDir = liveDirWith(OLD)
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const ciGate = (): CiGate => ({ state: 'red', detail: 'concluded failure' })

    updateLive(gitAt(SHA), { ...base(liveDir), ciGate })
    updateLive(gitAt(SHA), { ...base(liveDir), ciGate })

    expect(err).toHaveBeenCalledTimes(1)
    expect(log.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('CI gate concluded failure'))).toHaveLength(1)
  })

  it('deploys the next green sha after a red one, and a red sha whose gate is re-run to green', () => {
    const liveDir = liveDirWith(OLD)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const red = (): CiGate => ({ state: 'red', detail: 'concluded failure' })

    expect(updateLive(gitAt(SHA), { ...base(liveDir), ciGate: red }).status).toBe('ci-red')

    const next = 'c'.repeat(40)
    const nextGit = recordingGit({
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${next}\n` },
      'rev-parse HEAD': { stdout: `${OLD}\n` },
      [`checkout --detach --force ${next}`]: {},
      [`diff --name-only --no-renames ${OLD} ${next}`]: { stdout: 'src/a.ts\n' },
    })
    expect(updateLive(nextGit, { ...base(liveDir), ciGate: () => ({ state: 'success' }) })).toEqual({ status: 'built', sha: next })
    expect(readUpdaterState(liveDir)).toMatchObject({ phase: 'live', live: next })

    const rerunDir = liveDirWith(OLD)
    expect(updateLive(gitAt(SHA), { ...base(rerunDir), ciGate: red }).status).toBe('ci-red')
    expect(updateLive(gitAt(SHA), { ...base(rerunDir), ciGate: () => ({ state: 'success' }) }).status).toBe('built')
  })

  it('treats a failed gate lookup as pending and logs its error once per sha', () => {
    const liveDir = liveDirWith(OLD)
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const ciGate = (): CiGate => ({ state: 'error', detail: 'spawn gh ENOENT' })

    expect(updateLive(gitAt(SHA), { ...base(liveDir), ciGate })).toEqual({ status: 'waiting', sha: SHA })
    expect(updateLive(gitAt(SHA), { ...base(liveDir), ciGate })).toEqual({ status: 'waiting', sha: SHA })
    expect(builtShaOf(liveDir)).toBe(OLD)
    expect(err.mock.calls.filter((call) => String(call[0]).includes('spawn gh ENOENT'))).toHaveLength(1)

    // A new sha with the same failure logs its own line.
    const next = 'c'.repeat(40)
    const nextGit = recordingGit({ 'fetch origin develop': {}, 'rev-parse origin/develop': { stdout: `${next}\n` } })
    updateLive(nextGit, { ...base(liveDir), ciGate })
    expect(err.mock.calls.filter((call) => String(call[0]).includes('spawn gh ENOENT'))).toHaveLength(2)
  })

  it('PICKER_REQUIRE_CI=0 skips the gate and builds as before', () => {
    vi.stubEnv('PICKER_REQUIRE_CI', '0')
    const liveDir = liveDirWith(OLD)
    const ciGate = vi.fn((): CiGate => ({ state: 'red', detail: 'concluded failure' }))

    expect(updateLive(gitAt(SHA), { ...base(liveDir), ciGate })).toEqual({ status: 'built', sha: SHA })
    expect(ciGate).not.toHaveBeenCalled()
  })

  it('reads no gate when none is injected (a test never reaches the machine\'s gh)', () => {
    const liveDir = liveDirWith(OLD)
    expect(updateLive(gitAt(SHA), base(liveDir)).status).toBe('built')
  })
})

describe('a pending newest gate falls back to an older passed commit (docketship#4784)', () => {
  const MID = 'c'.repeat(40)
  const GOOD = 'd'.repeat(40)
  const OLDER = 'e'.repeat(40)
  const PENDING: CiGate = { state: 'pending', detail: 'has no check run yet' }
  const RED: CiGate = { state: 'red', detail: 'concluded cancelled' }
  const PASSED: CiGate = { state: 'success' }

  /** `origin/develop` is at SHA; `behind` lists the first-parent commits between the running build (OLD) and SHA, newest first. */
  const gitBehind = (...behind: string[]) =>
    recordingGit({
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${SHA}\n` },
      'rev-parse HEAD': { stdout: `${OLD}\n` },
      [`rev-list --first-parent --ancestry-path ${OLD}..${SHA}`]: { stdout: [SHA, ...behind].map((sha) => `${sha}\n`).join('') },
      ...Object.fromEntries(behind.flatMap((sha) => [
        [`checkout --detach --force ${sha}`, {}],
        [`diff --name-only --no-renames ${OLD} ${sha}`, { stdout: 'src/a.ts\n' }],
      ])),
    })

  /** A gate per sha; a sha not listed is pending. `asked` records each lookup in order. */
  const gates = (bySha: Record<string, CiGate>) => {
    const asked: string[] = []
    return {
      asked,
      ciGate: (sha: string): CiGate => {
        asked.push(sha)
        return bySha[sha] ?? PENDING
      },
    }
  }

  const quiet = () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    return vi.spyOn(console, 'log').mockImplementation(() => {})
  }

  it('builds the newest older commit whose gate passed, and reads no gate past it', () => {
    const liveDir = liveDirWith(OLD)
    const log = quiet()
    const git = gitBehind(MID, GOOD, OLDER)
    const { asked, ciGate } = gates({ [GOOD]: PASSED, [OLDER]: PASSED })

    expect(updateLive(git, { ...base(liveDir), ciGate })).toEqual({ status: 'built', sha: GOOD })

    expect(asked).toEqual([SHA, MID, GOOD])
    expect(git.calls.filter((call) => call.startsWith('checkout'))).toEqual([`checkout --detach --force ${GOOD}`])
    expect(builtShaOf(liveDir)).toBe(GOOD)
    expect(readUpdaterState(liveDir)).toMatchObject({ phase: 'live', target: GOOD, live: GOOD })
    expect(log.mock.calls.map((call) => String(call[0])).join('\n')).toContain(`${SHA}: CI gate has no check run yet; building the older ${GOOD}`)
  })

  it('walks back from the newest commit once the maximum wait ends the quiet period', () => {
    const liveDir = liveDirWith(OLD)
    quiet()
    writeFileSync(join(liveDir, UPDATER_STATE_FILE), JSON.stringify({ phase: 'waiting', target: MID, live: OLD, at: new Date(T0).toISOString(), since: new Date(T0).toISOString() }))
    const { ciGate } = gates({ [GOOD]: PASSED })

    const result = updateLive(gitBehind(MID, GOOD), { ...base(liveDir), quietMs: 5 * MIN, maxWaitMs: 6 * MIN, now: () => T0 + 7 * MIN, ciGate })

    expect(result).toEqual({ status: 'built', sha: GOOD })
  })

  it('builds nothing when every older commit failed or has not passed', () => {
    const liveDir = liveDirWith(OLD)
    quiet()
    const git = gitBehind(MID, GOOD)
    const { asked, ciGate } = gates({ [MID]: RED, [GOOD]: { state: 'pending', detail: 'is in_progress' } })

    expect(updateLive(git, { ...base(liveDir), ciGate })).toEqual({ status: 'waiting', sha: SHA })

    expect(asked).toEqual([SHA, MID, GOOD])
    expect(git.calls.some((call) => call.startsWith('checkout'))).toBe(false)
    expect(builtShaOf(liveDir)).toBe(OLD)
    expect(readUpdaterState(liveDir)).toMatchObject({ phase: 'waiting', target: SHA, live: OLD })
  })

  it.each<[string, CiGate]>([
    ['failed', { state: 'red', detail: 'concluded failure' }],
    ['unreadable', { state: 'error', detail: 'spawn gh ENOENT' }],
  ])('does not walk back when the newest gate is %s', (_label, newest) => {
    const liveDir = liveDirWith(OLD)
    quiet()
    const git = gitBehind(GOOD)
    const { asked, ciGate } = gates({ [SHA]: newest, [GOOD]: PASSED })

    updateLive(git, { ...base(liveDir), ciGate })

    expect(asked).toEqual([SHA])
    expect(builtShaOf(liveDir)).toBe(OLD)
  })

  it('stops the walk at a failed lookup and builds nothing', () => {
    const liveDir = liveDirWith(OLD)
    quiet()
    const { asked, ciGate } = gates({ [MID]: { state: 'error', detail: 'gh api exited 1' }, [GOOD]: PASSED })

    expect(updateLive(gitBehind(MID, GOOD), { ...base(liveDir), ciGate }).status).toBe('waiting')

    expect(asked).toEqual([SHA, MID])
    expect(builtShaOf(liveDir)).toBe(OLD)
  })

  it('reads at most the 30 newest older commits', () => {
    const liveDir = liveDirWith(OLD)
    quiet()
    const behind = Array.from({ length: 31 }, (_, index) => index.toString(16).padStart(40, '0'))
    const { asked, ciGate } = gates({ [behind[30] ?? '']: PASSED })

    expect(updateLive(gitBehind(...behind), { ...base(liveDir), ciGate }).status).toBe('waiting')

    expect(asked).toEqual([SHA, ...behind.slice(0, 30)])
  })

  it('keeps waiting when git cannot list the older commits', () => {
    const liveDir = liveDirWith(OLD)
    quiet()
    const git = recordingGit({ 'fetch origin develop': {}, 'rev-parse origin/develop': { stdout: `${SHA}\n` } })

    expect(updateLive(git, { ...base(liveDir), ciGate: () => PENDING }).status).toBe('waiting')
    expect(builtShaOf(liveDir)).toBe(OLD)
  })
})

describe('parseGateCheckRuns', () => {
  const body = (...runs: Array<{ status: string; conclusion: string | null }>): string => JSON.stringify({ total_count: runs.length, check_runs: runs.map((run) => ({ name: 'gate', ...run })) })

  it('is success for a completed gate with conclusion success', () => {
    expect(parseGateCheckRuns(body({ status: 'completed', conclusion: 'success' }))).toEqual({ state: 'success' })
  })

  it('is pending when no gate check run exists yet', () => {
    expect(parseGateCheckRuns(body())).toMatchObject({ state: 'pending', detail: expect.stringContaining('no check run') })
  })

  it.each(['queued', 'in_progress', 'waiting', 'pending'])('is pending while the gate status is %s', (status) => {
    expect(parseGateCheckRuns(body({ status, conclusion: null }))).toMatchObject({ state: 'pending', detail: expect.stringContaining(status) })
  })

  it.each(['failure', 'timed_out', 'cancelled', 'startup_failure'])('is red for a completed gate that concluded %s', (conclusion) => {
    expect(parseGateCheckRuns(body({ status: 'completed', conclusion }))).toMatchObject({ state: 'red', detail: expect.stringContaining(conclusion) })
  })

  it.each(['skipped', 'neutral', 'stale', 'action_required'])('is pending, never success, for a completed gate that concluded %s', (conclusion) => {
    expect(parseGateCheckRuns(body({ status: 'completed', conclusion }))).toMatchObject({ state: 'pending', detail: expect.stringContaining(conclusion) })
  })

  it('reads the newest run when a re-run left two (the first listed is the latest)', () => {
    expect(parseGateCheckRuns(body({ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'failure' }))).toEqual({ state: 'success' })
  })

  it('is an error for output that is not the check-runs JSON', () => {
    expect(parseGateCheckRuns('not json')).toMatchObject({ state: 'error' })
    expect(parseGateCheckRuns('{"message":"Not Found"}')).toMatchObject({ state: 'error' })
  })
})

describe('ciGateFromRunner', () => {
  it('runs gh api for the gate check run of the sha in the main checkout', () => {
    const calls: Array<{ args: string[]; cwd: string }> = []
    const gate = ciGateFromRunner((args, cwd) => {
      calls.push({ args, cwd })
      return JSON.stringify({ check_runs: [{ name: 'gate', status: 'completed', conclusion: 'success' }] })
    })

    expect(gate(SHA, '/repo')).toEqual({ state: 'success' })
    expect(calls).toEqual([{ args: ['api', `repos/{owner}/{repo}/commits/${SHA}/check-runs?check_name=gate&filter=latest`], cwd: '/repo' }])
  })

  it('turns a throwing command (gh missing, offline) into an error state naming the failure', () => {
    const gate = ciGateFromRunner(() => {
      throw new Error('spawn gh ENOENT')
    })
    expect(gate(SHA, '/repo')).toEqual({ state: 'error', detail: expect.stringContaining('spawn gh ENOENT') })
  })
})
