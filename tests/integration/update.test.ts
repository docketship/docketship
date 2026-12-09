import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { recordingGit } from '../helpers/recording-git.js'
import { scriptedGit } from '../helpers/scripted-git.js'
import { defaultBrowserInstallCmd, defaultBuildCmd, defaultEnvFile, defaultInstallCmd, defaultKickstart, defaultLoadCheckCmd, installedLabels, runUpdateTick, updateLive } from '../../launchd/update.js'
import { readUpdaterState, UPDATER_MAX_WAIT_MS, UPDATER_STATE_FILE } from '../../src/producer/common/updater-state.js'
import { realTmpDir, tmpDir } from '../helpers/tmp.js'

const SHA = 'a'.repeat(40)
const BUILT_SHA = ['dist', '.built-sha']

/** A live worktree directory that already exists (so no `worktree add` runs), optionally holding a `.built-sha`. */
function liveDirWith(builtSha: string | null): string {
  const live = realTmpDir('picker-update-scripted-')
  if (builtSha !== null) {
    mkdirSync(join(live, ...BUILT_SHA.slice(0, -1)), { recursive: true })
    writeFileSync(join(live, ...BUILT_SHA), `${builtSha}\n`)
  }
  return live
}

describe('updateLive through a scripted git', () => {
  it('reports up-to-date, running no build, when .built-sha already names the sha git resolves for the ref', () => {
    const git = scriptedGit({
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${SHA}\n` },
    })

    const result = updateLive(git, { repo: '/repo', quietMs: 0, liveDir: liveDirWith(SHA), build: 'exit 1' })

    expect(result).toEqual({ status: 'up-to-date', sha: SHA })
  })

  it('checks out the sha git resolves, builds, and records it in .built-sha', () => {
    const liveDir = liveDirWith('b'.repeat(40))
    const git = scriptedGit({
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${SHA}\n` },
      [`checkout --detach --force ${SHA}`]: {},
    })

    const result = updateLive(git, { repo: '/repo', quietMs: 0, liveDir, build: 'true' })

    expect(result).toEqual({ status: 'built', sha: SHA })
    expect(readFileSync(join(liveDir, ...BUILT_SHA), 'utf8').trim()).toBe(SHA)
  })

  it('adds the live worktree detached at the ref when the directory is missing', () => {
    const parent = realTmpDir('picker-update-scripted-')
    const liveDir = join(parent, 'live')
    const git = recordingGit({
      'fetch origin develop': {},
      [`worktree add --detach ${liveDir} origin/develop`]: {},
      'rev-parse origin/develop': { stdout: `${SHA}\n` },
      [`checkout --detach --force ${SHA}`]: {},
    })

    // `worktree add` is scripted, so the directory stays absent and the build cannot start in it.
    updateLive(git, { repo: '/repo', quietMs: 0, liveDir, build: 'true' })

    expect(git.calls).toEqual([
      'fetch origin develop',
      `worktree add --detach ${liveDir} origin/develop`,
      'rev-parse origin/develop',
      `checkout --detach --force ${SHA}`,
    ])
  })

  it('finds the main checkout from the first entry of `git worktree list --porcelain` when no repo is given', () => {
    const git = scriptedGit({
      'worktree list --porcelain': { stdout: 'worktree /main/checkout\nHEAD abc\n\nworktree /other\n' },
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${SHA}\n` },
    })

    const result = updateLive(git, { liveDir: liveDirWith(SHA) })

    expect(result).toEqual({ status: 'up-to-date', sha: SHA })
  })

  it('logs the tail of the build output when the build fails', () => {
    const git = scriptedGit({
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${SHA}\n` },
      [`checkout --detach --force ${SHA}`]: {},
    })
    const errors: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((line: string) => errors.push(line))

    try {
      const result = updateLive(git, {
        repo: '/repo',
        quietMs: 0,
        liveDir: liveDirWith(null),
        // pnpm prints ERR_PNPM_* to stdout, which execSync's error message leaves out.
        build: "printf 'ERR_PNPM_%s\\n' NO_TTY_ON_STDOUT; exit 1",
      })
      expect(result.status).toBe('build-failed')
    } finally {
      spy.mockRestore()
    }

    expect(errors.join('\n')).toContain('ERR_PNPM_NO_TTY_ON_STDOUT')
  })

  it('builds with the configured pnpm when a stray pnpm sits in the PATH dir the vite-plus node shim injected', () => {
    const bins = realTmpDir('picker-update-path-')
    const injectedDir = join(bins, 'js_runtime-bin')
    const configuredDir = join(bins, 'vite-plus-bin')
    const marker = join(bins, 'configured-pnpm-ran')
    mkdirSync(injectedDir)
    writeFileSync(join(injectedDir, 'pnpm'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    mkdirSync(configuredDir)
    writeFileSync(join(configuredDir, 'pnpm'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 })
    const git = scriptedGit({
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${SHA}\n` },
      [`checkout --detach --force ${SHA}`]: {},
    })

    const result = updateLive(git, {
      repo: '/repo',
      quietMs: 0,
      liveDir: liveDirWith(null),
      build: 'pnpm install',
      nodeDir: injectedDir,
      env: { PATH: `${injectedDir}:${configuredDir}:/usr/bin:/bin`, VP_PATH_INJECTED_TOOLS: 'node,npm,npx' },
    })

    expect(result).toEqual({ status: 'built', sha: SHA })
    expect(existsSync(marker)).toBe(true)
  })

  it('throws when git fails to fetch', () => {
    const git = scriptedGit({ 'fetch origin develop': { code: 128, stderr: 'fatal: unable to access' } })

    expect(() => updateLive(git, { repo: '/repo', quietMs: 0, liveDir: liveDirWith(null) })).toThrow(/fatal: unable to access/)
  })
})

// docketship#539: verify-live reads these states instead of polling a build in progress.
describe('the updater state file', () => {
  const OLD = 'b'.repeat(40)
  const scripted = () =>
    scriptedGit({
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${SHA}\n` },
      [`checkout --detach --force ${SHA}`]: {},
    })

  it('says building during the build, and live after', () => {
    const liveDir = liveDirWith(OLD)
    const stateFile = join(liveDir, UPDATER_STATE_FILE)
    const seen = join(liveDir, 'seen')
    updateLive(scripted(), {
      repo: '/repo',
      quietMs: 0,
      liveDir,
      build: `cp '${stateFile}' '${seen}-build'`,
    })

    expect(JSON.parse(readFileSync(`${seen}-build`, 'utf8'))).toMatchObject({ phase: 'building', target: SHA, live: OLD })
    expect(readUpdaterState(liveDir)).toMatchObject({ phase: 'live', target: SHA, live: SHA })
  })

  it('says failed with the build output, keeping the previous live sha', () => {
    const liveDir = liveDirWith(OLD)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      updateLive(scripted(), { repo: '/repo', quietMs: 0, liveDir, build: "printf 'ERR_PNPM_%s\\n' NO_TTY; exit 1" })
    } finally {
      spy.mockRestore()
    }

    const state = readUpdaterState(liveDir)
    expect(state).toMatchObject({ phase: 'failed', target: SHA, live: OLD })
    expect(state?.error).toContain('ERR_PNPM_NO_TTY')
  })

  it('stays failed through a retry of the same sha until the build succeeds', () => {
    const liveDir = liveDirWith(OLD)
    const stateFile = join(liveDir, UPDATER_STATE_FILE)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      updateLive(scripted(), { repo: '/repo', quietMs: 0, liveDir, build: 'exit 1' })
      updateLive(scripted(), { repo: '/repo', quietMs: 0, liveDir, build: `cp '${stateFile}' '${liveDir}/retry'; exit 1` })
    } finally {
      spy.mockRestore()
    }

    expect(JSON.parse(readFileSync(join(liveDir, 'retry'), 'utf8'))).toMatchObject({ phase: 'failed', target: SHA })
  })

  it('says live when the build is already current and no state exists yet', () => {
    const liveDir = liveDirWith(SHA)
    updateLive(scripted(), { repo: '/repo', quietMs: 0, liveDir, build: 'exit 1' })
    expect(readUpdaterState(liveDir)).toMatchObject({ phase: 'live', target: SHA, live: SHA })
  })
})

const emptyAgentsDir = (): string => realTmpDir('agents-')

describe('the updater default kickstart targets', () => {
  it('kickstarts the hub and agent under every prefix the machine installed them with', () => {
    const dir = emptyAgentsDir()
    writeFileSync(join(dir, 'com.example.docketship-hub.plist'), '')
    expect(defaultKickstart(501, dir).labels).toEqual(['com.docketship.docketship-hub', 'com.example.docketship-hub', 'com.docketship.docketship-agent', 'com.docketship.docketship-frame'])
    expect(installedLabels('docketship-agent', join(dir, 'missing'))).toEqual(['com.docketship.docketship-agent'])
  })

  // docketship#3633: the wall frame job serves `dist/` from the live worktree, so a build leaves it on the old bundle until it restarts.
  it('includes the wall frame job under every prefix the machine installed it with', () => {
    const dir = emptyAgentsDir()
    writeFileSync(join(dir, 'com.example.docketship-frame.plist'), '')
    expect(defaultKickstart(501, dir).labels).toEqual(expect.arrayContaining(['com.docketship.docketship-frame', 'com.example.docketship-frame']))
  })
})

// docketship#575: the updater waits for a quiet develop, skips a kickstart for docs-only diffs, and builds at background priority.
describe('the updater quiet period and docs-only skip through a scripted git', () => {
  const OLD = 'b'.repeat(40)
  const T0 = Date.parse('2026-10-10T12:00:00Z')
  const scripted = (diff?: string) =>
    scriptedGit({
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${SHA}\n` },
      'rev-parse HEAD': { stdout: `${OLD}\n` },
      [`checkout --detach --force ${SHA}`]: {},
      [`checkout --detach --force ${OLD}`]: {},
      ...(diff === undefined ? {} : { [`diff --name-only --no-renames ${OLD} ${SHA}`]: { stdout: diff } }),
    })

  it('says waiting with the time it first saw the sha, keeps that time on later ticks, and builds once the quiet period has passed', () => {
    const liveDir = liveDirWith(OLD)
    const base = { repo: '/repo', liveDir, build: 'true', quietMs: 5 * 60_000 }

    expect(updateLive(scripted('src/a.ts\n'), { ...base, now: () => T0 })).toEqual({ status: 'waiting', sha: SHA })
    expect(readUpdaterState(liveDir)).toMatchObject({ phase: 'waiting', target: SHA, live: OLD, at: new Date(T0).toISOString() })

    expect(updateLive(scripted('src/a.ts\n'), { ...base, now: () => T0 + 4 * 60_000 }).status).toBe('waiting')
    expect(readUpdaterState(liveDir)).toMatchObject({ phase: 'waiting', at: new Date(T0).toISOString() })

    expect(updateLive(scripted('src/a.ts\n'), { ...base, now: () => T0 + 5 * 60_000 })).toEqual({ status: 'built', sha: SHA })
    expect(readUpdaterState(liveDir)).toMatchObject({ phase: 'live', target: SHA, live: SHA })
  })

  it('restarts the quiet period when the sha changes under a waiting record', () => {
    const liveDir = liveDirWith(OLD)
    writeFileSync(
      join(liveDir, UPDATER_STATE_FILE),
      JSON.stringify({ phase: 'waiting', target: 'c'.repeat(40), live: OLD, at: new Date(T0).toISOString() }),
    )
    const result = updateLive(scripted('src/a.ts\n'), { repo: '/repo', liveDir, build: 'true', quietMs: 5 * 60_000, maxWaitMs: 20 * 60_000, now: () => T0 + 10 * 60_000 })

    expect(result.status).toBe('waiting')
    expect(readUpdaterState(liveDir)).toMatchObject({ phase: 'waiting', target: SHA, at: new Date(T0 + 10 * 60_000).toISOString() })
  })

  // docketship#585: a merge every 4 minutes keeps replacing the waiting record, so the quiet period alone never ends; the maximum wait bounds it.
  // 2026-11-11, James: with autostart merging all night, the 30-minute wait (#1611) kept a merge off the page for up to 30 minutes. The plist and the maximum wait are 5 minutes, so a merge reaches the page within about 5 minutes and a burst restarts the hub at most about 12 times an hour.
  it("keeps the maximum wait at 5 minutes and builds at least 5 minutes apart when a new sha lands every 2 minutes for 30 minutes", () => {
    expect(UPDATER_MAX_WAIT_MS).toBe(5 * 60_000)
    const liveDir = liveDirWith(OLD)
    const MIN = 60_000
    const tick = (minute: number) => {
      const sha = String(Math.floor(minute / 2) + 1).padStart(40, "0")
      const git = scriptedGit({
        "fetch origin develop": {},
        "rev-parse origin/develop": { stdout: `${sha}\n` },
        [`checkout --detach --force ${sha}`]: {},
        [`diff --name-only --no-renames ${OLD} ${sha}`]: { stdout: "src/a.ts\n" },
      })
      return updateLive(git, { repo: "/repo", liveDir, build: "true", quietMs: 5 * MIN, now: () => T0 + minute * MIN })
    }
    const builtAt: number[] = []
    for (let minute = 0; minute <= 30; minute++) if (tick(minute).status === "built") builtAt.push(minute)
    expect(builtAt[0]).toBeLessThanOrEqual(6)
    builtAt.slice(1).forEach((minute, i) => expect(minute - (builtAt[i] ?? 0)).toBeGreaterThanOrEqual(5))
    expect(builtAt.length).toBeLessThanOrEqual(6)
  })

  it('keeps the first waiting time as `since` when the sha changes, resets `at`, and clears `since` once a build succeeds', () => {
    const liveDir = liveDirWith(OLD)
    const base = { repo: '/repo', liveDir, build: 'true', quietMs: 5 * 60_000, maxWaitMs: 20 * 60_000 }
    const other = 'c'.repeat(40)
    const otherGit = scriptedGit({
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${other}\n` },
      [`checkout --detach --force ${other}`]: {},
      [`diff --name-only --no-renames ${OLD} ${other}`]: { stdout: 'src/a.ts\n' },
    })

    updateLive(scripted('src/a.ts\n'), { ...base, now: () => T0 })
    expect(updateLive(otherGit, { ...base, now: () => T0 + 4 * 60_000 }).status).toBe('waiting')
    expect(readUpdaterState(liveDir)).toMatchObject({ phase: 'waiting', target: other, at: new Date(T0 + 4 * 60_000).toISOString(), since: new Date(T0).toISOString() })

    expect(updateLive(otherGit, { ...base, now: () => T0 + 20 * 60_000 }).status).toBe('built')
    expect(readUpdaterState(liveDir)?.since).toBeUndefined()
  })

  it('reads PICKER_MAX_WAIT_MS as the maximum wait when the option is absent', () => {
    vi.stubEnv('PICKER_MAX_WAIT_MS', String(10 * 60_000))
    try {
      const liveDir = liveDirWith(OLD)
      writeFileSync(
        join(liveDir, UPDATER_STATE_FILE),
        JSON.stringify({ phase: 'waiting', target: 'c'.repeat(40), live: OLD, at: new Date(T0 + 9 * 60_000).toISOString(), since: new Date(T0).toISOString() }),
      )
      const result = updateLive(scripted('src/a.ts\n'), { repo: '/repo', liveDir, build: 'true', quietMs: 5 * 60_000, now: () => T0 + 10 * 60_000 })
      expect(result.status).toBe('built')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('does not wait before the first build, when .built-sha is missing', () => {
    const result = updateLive(scripted(), { repo: '/repo', liveDir: liveDirWith(null), build: 'true', quietMs: 5 * 60_000, now: () => T0 })
    expect(result.status).toBe('built')
  })

  // #1235: recording `.built-sha` without checking the worktree out left HEAD and `dist/cli.js --version` on an older
  // commit forever, so the Done-when's `git log -1` and `--version` both lied about what the sweep runs.
  it('checks the worktree out and rebuilds dist, without an install or a kickstart, when the diff touches only reqts/, docs/, tests/ or *.md', () => {
    const liveDir = liveDirWith(OLD)
    const built = join(liveDir, 'build-ran')
    const git = recordingGit({
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${SHA}\n` },
      'rev-parse HEAD': { stdout: `${OLD}\n` },
      [`checkout --detach --force ${SHA}`]: {},
      [`diff --name-only --no-renames ${OLD} ${SHA}`]: { stdout: 'reqts/a.md\ndocs/b.txt\ntests/c.test.ts\nREADME.md\n' },
    })
    const result = updateLive(git, { repo: '/repo', liveDir, quietMs: 0, install: 'exit 1', build: `touch '${built}'` })

    expect(result).toEqual({ status: 'unchanged', sha: SHA })
    expect(git.calls).toContain(`checkout --detach --force ${SHA}`)
    expect(existsSync(built)).toBe(true)
    expect(readUpdaterState(liveDir)).toMatchObject({ phase: 'unchanged', target: SHA, live: OLD })
    expect(readFileSync(join(liveDir, ...BUILT_SHA), 'utf8').trim()).toBe(SHA)
  })

  it('leaves .built-sha on the previous commit when the docs-only rebuild fails, so the next tick retries it', () => {
    const liveDir = liveDirWith(OLD)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let result
    try {
      result = updateLive(scripted('docs/b.txt\n'), { repo: '/repo', liveDir, quietMs: 0, build: 'exit 1' })
    } finally {
      spy.mockRestore()
    }

    expect(result.status).toBe('build-failed')
    expect(readFileSync(join(liveDir, ...BUILT_SHA), 'utf8').trim()).toBe(OLD)
  })

  it('builds in full when the diff cannot be read, because a missing built commit says nothing about what changed', () => {
    const liveDir = liveDirWith(OLD)
    const result = updateLive(scripted(), { repo: '/repo', liveDir, quietMs: 0, build: 'true' })
    expect(result.status).toBe('built')
  })
})

describe('the page build reads the Sentry DSN (docketship#2866)', () => {
  const git = () =>
    scriptedGit({
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${SHA}\n` },
      [`checkout --detach --force ${SHA}`]: {},
    })

  /** Runs one build whose command writes the `SENTRY_DSN` it sees to a file; returns that value (null: the variable was unset) and the logged lines. */
  function buildSeeing(env: NodeJS.ProcessEnv, envFileText: string | null): { seen: string | null; logs: string[] } {
    const dir = realTmpDir('picker-update-dsn-')
    const out = join(dir, 'seen')
    const envFile = join(dir, 'env')
    if (envFileText !== null) writeFileSync(envFile, envFileText)
    const logs: string[] = []
    const log = vi.spyOn(console, 'log').mockImplementation((line: string) => logs.push(line))
    const error = vi.spyOn(console, 'error').mockImplementation((line: string) => logs.push(line))
    try {
      const result = updateLive(git(), {
        repo: '/repo',
        quietMs: 0,
        liveDir: liveDirWith(null),
        build: `if [ "\${SENTRY_DSN+set}" = set ]; then printf %s "$SENTRY_DSN" > ${out}; fi`,
        env: { PATH: '/usr/bin:/bin', ...env },
        envFile,
      })
      expect(result.status).toBe('built')
    } finally {
      log.mockRestore()
      error.mockRestore()
    }
    return { seen: existsSync(out) ? readFileSync(out, 'utf8') : null, logs }
  }

  it('passes DOCKETSHIP_SENTRY_DSN from the env file to the build as SENTRY_DSN when its own environment has none', () => {
    const { seen, logs } = buildSeeing({}, '# comment\nDOCKETSHIP_HUB_TOKEN=t\nDOCKETSHIP_SENTRY_DSN="https://key@o1.ingest.sentry.io/2"\n')

    expect(seen).toBe('https://key@o1.ingest.sentry.io/2')
    expect(logs.filter((line) => line.includes('SENTRY_DSN'))).toEqual([])
  })

  it('keeps a SENTRY_DSN the updater already has over the env file', () => {
    const { seen } = buildSeeing({ SENTRY_DSN: 'https://own@o1.ingest.sentry.io/1' }, 'DOCKETSHIP_SENTRY_DSN=https://file@o1.ingest.sentry.io/2\n')

    expect(seen).toBe('https://own@o1.ingest.sentry.io/1')
  })

  it('builds with no SENTRY_DSN and logs one line naming the missing DSN when there is no env file and no SENTRY_DSN', () => {
    const { seen, logs } = buildSeeing({}, null)

    expect(seen).toBeNull()
    expect(logs.filter((line) => line.includes('SENTRY_DSN'))).toHaveLength(1)
    expect(logs.find((line) => line.includes('SENTRY_DSN'))).toContain('DOCKETSHIP_SENTRY_DSN')
  })

  it('logs the same one line when the env file has no DOCKETSHIP_SENTRY_DSN', () => {
    const { seen, logs } = buildSeeing({}, 'DOCKETSHIP_HUB_TOKEN=t\n')

    expect(seen).toBeNull()
    expect(logs.filter((line) => line.includes('SENTRY_DSN'))).toHaveLength(1)
  })

  it('passes the DSN to the docs-only rebuild too', () => {
    const dir = realTmpDir('picker-update-dsn-docs-')
    const out = join(dir, 'seen')
    const envFile = join(dir, 'env')
    writeFileSync(envFile, 'DOCKETSHIP_SENTRY_DSN=https://file@o1.ingest.sentry.io/2\n')
    const built = 'b'.repeat(40)
    const docsGit = scriptedGit({
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${SHA}\n` },
      [`diff --name-only --no-renames ${built} ${SHA}`]: { stdout: 'docs/a.md\n' },
      'rev-parse HEAD': { stdout: `${built}\n` },
      [`checkout --detach --force ${SHA}`]: {},
    })

    const result = updateLive(docsGit, { repo: '/repo', quietMs: 0, liveDir: liveDirWith(built), build: `printf %s "$SENTRY_DSN" > ${out}`, env: { PATH: '/usr/bin:/bin' }, envFile })

    expect(result.status).toBe('unchanged')
    expect(readFileSync(out, 'utf8')).toBe('https://file@o1.ingest.sentry.io/2')
  })
})

describe('the updater default env file (docketship#2866)', () => {
  it('names the file the hub reads, under the user\'s home', () => {
    expect(defaultEnvFile()).toBe(join(homedir(), '.config', 'docketship', 'env'))
  })
})

describe('the updater default commands', () => {
  // #2177: `taskpolicy -b` left Alpha's install runnable but unscheduled for 93 minutes at load average 135. `nice -n 10` is the priority #1741 measured at load 50 and up.
  it('runs the default install and build under `nice -n 10`, never `taskpolicy -b`', () => {
    expect(defaultInstallCmd()).toBe('nice -n 10 pnpm install --frozen-lockfile')
    expect(defaultBuildCmd()).toBe('nice -n 10 pnpm build')
  })
})

describe('a step that never finishes (docketship#2177)', () => {
  const git = () =>
    scriptedGit({
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${SHA}\n` },
      'diff --name-only --no-renames bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa': { stdout: 'pnpm-lock.yaml\n' },
      [`checkout --detach --force ${SHA}`]: {},
    })
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  it('kills an install that outlives its timeout, with every process it started, logs it, and records the sha as failed so the next tick retries', async () => {
    const liveDir = liveDirWith('b'.repeat(40))
    const pidFile = join(realTmpDir('picker-update-hang-'), 'child.pid')
    const errors: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((line: string) => errors.push(line))
    const started = Date.now()
    let result
    try {
      // The grandchild ignores SIGTERM, like the pnpm-native child on Alpha.
      result = runUpdateTick(git(), {
        repo: '/repo',
        quietMs: 0,
        liveDir,
        install: `(trap '' TERM; sleep 60) & echo $! > '${pidFile}'; wait`,
        build: 'true',
        stepTimeoutMs: 400,
      })
    } finally {
      spy.mockRestore()
    }

    expect(Date.now() - started).toBeLessThan(10_000)
    expect(result).toEqual({ status: 'build-failed', sha: SHA })
    expect(errors.join('\n')).toMatch(/build failed for a{40}: .*install.*timed out after 400 ms/s)
    expect(readUpdaterState(liveDir)).toMatchObject({ target: SHA, phase: 'failed', live: 'b'.repeat(40) })
    expect(readFileSync(join(liveDir, ...BUILT_SHA), 'utf8').trim()).toBe('b'.repeat(40))
    const grandchild = Number(readFileSync(pidFile, 'utf8').trim())
    // process.kill(pid, 0) succeeds for a killed process its parent has not reaped yet (docketship#2272).
    await vi.waitFor(() => expect(alive(grandchild)).toBe(false), { timeout: 2000, interval: 25 })
  })

  it('runs the retry on the next tick: a later tick with a working install builds the same sha', () => {
    const liveDir = liveDirWith('b'.repeat(40))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      updateLive(git(), { repo: '/repo', quietMs: 0, liveDir, install: 'sleep 60', build: 'true', stepTimeoutMs: 300 })
      const retry = updateLive(git(), { repo: '/repo', quietMs: 0, liveDir, install: 'true', build: 'true', stepTimeoutMs: 300 })
      expect(retry).toEqual({ status: 'built', sha: SHA })
    } finally {
      spy.mockRestore()
    }
  })

  it('times out a build step the same way', () => {
    const liveDir = liveDirWith('b'.repeat(40))
    const errors: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((line: string) => errors.push(line))
    try {
      const result = updateLive(git(), { repo: '/repo', quietMs: 0, liveDir, install: 'true', build: 'sleep 60', stepTimeoutMs: 300 })
      expect(result.status).toBe('build-failed')
    } finally {
      spy.mockRestore()
    }
    expect(errors.join('\n')).toMatch(/build.*timed out after 300 ms/s)
  })
})

describe('an install that did not finish (docketship#2177)', () => {
  const OLD_SHA = 'b'.repeat(40)
  const git = (changed: string) =>
    scriptedGit({
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${SHA}\n` },
      [`checkout --detach --force ${SHA}`]: {},
      [`diff --name-only --no-renames ${OLD_SHA} ${SHA}`]: { stdout: `${changed}\n` },
    })

  it('installs again on the next tick, though the lockfile did not change', () => {
    const liveDir = liveDirWith(OLD_SHA)
    const ran = join(liveDir, 'installs')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      updateLive(git('pnpm-lock.yaml'), { repo: '/repo', quietMs: 0, liveDir, install: 'sleep 30', build: 'true', stepTimeoutMs: 300 })
    } finally {
      spy.mockRestore()
    }
    const second = updateLive(git('src/a.ts'), { repo: '/repo', quietMs: 0, liveDir, install: `echo x >> '${ran}'`, build: 'true' })

    expect(second.status).toBe('built')
    expect(readFileSync(ran, 'utf8').trim()).toBe('x')
  })
})

// docketship#4284: a playwright-core bump needs its own Chromium revision, and nothing installed it, so verify-daily reported every feature as `harness`.
describe('the Chromium install after a dependency install (docketship#4284)', () => {
  const OLD_SHA = 'b'.repeat(40)
  const git = (changed: string) =>
    scriptedGit({
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${SHA}\n` },
      [`checkout --detach --force ${SHA}`]: {},
      [`diff --name-only --no-renames ${OLD_SHA} ${SHA}`]: { stdout: `${changed}\n` },
    })

  it('installs Chromium through playwright-core, under `nice -n 10`', () => {
    expect(defaultBrowserInstallCmd()).toBe('nice -n 10 pnpm exec playwright-core install chromium')
  })

  it('runs the Chromium install after the dependency install, with PLAYWRIGHT_SKIP_BROWSER_GC=1', () => {
    const liveDir = liveDirWith(OLD_SHA)
    const log = join(liveDir, 'steps')

    const result = updateLive(git('pnpm-lock.yaml'), {
      repo: '/repo',
      quietMs: 0,
      liveDir,
      install: `echo install >> '${log}'`,
      browserInstall: `echo "browser gc=$PLAYWRIGHT_SKIP_BROWSER_GC" >> '${log}'`,
      build: `echo build >> '${log}'`,
    })

    expect(result.status).toBe('built')
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['install', 'browser gc=1', 'build'])
  })

  it('runs no Chromium install when the lockfile did not change', () => {
    const liveDir = liveDirWith(OLD_SHA)
    const log = join(liveDir, 'steps')

    updateLive(git('src/a.ts'), { repo: '/repo', quietMs: 0, liveDir, install: 'true', browserInstall: `echo browser >> '${log}'`, build: 'true' })

    expect(existsSync(log)).toBe(false)
  })

  it('builds anyway when the Chromium install fails, and tries again on the next build', () => {
    const liveDir = liveDirWith(OLD_SHA)
    const log = join(liveDir, 'steps')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let first
    try {
      first = updateLive(git('pnpm-lock.yaml'), { repo: '/repo', quietMs: 0, liveDir, install: 'true', browserInstall: 'exit 1', build: 'true' })
    } finally {
      spy.mockRestore()
    }
    const NEXT_SHA = 'c'.repeat(40)
    const nextGit = scriptedGit({
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${NEXT_SHA}\n` },
      [`checkout --detach --force ${NEXT_SHA}`]: {},
      [`diff --name-only --no-renames ${SHA} ${NEXT_SHA}`]: { stdout: 'src/a.ts\n' },
    })
    const second = updateLive(nextGit, { repo: '/repo', quietMs: 0, liveDir, install: 'true', browserInstall: `echo browser >> '${log}'`, build: 'true' })

    expect(first.status).toBe('built')
    expect(second.status).toBe('built')
    expect(readFileSync(log, 'utf8').trim()).toBe('browser')
  })
})

describe('the default load check (docketship#589)', () => {
  it('imports launchd/update.ts from the repo checkout without running a tick', () => {
    const output = execSync(defaultLoadCheckCmd(), { cwd: join(import.meta.dirname, '..', '..'), encoding: 'utf8', stdio: 'pipe' })

    expect(output).toBe('')
  })
})

describe('updater tick heartbeat', () => {
  it('records a failed tick with the error when the git runner throws', async () => {
    const { runUpdateTick } = await import('../../launchd/update.js')
    const { readUpdaterTick } = await import('../helpers/updater-tick.js')
    const dir = tmpDir('tick-')
    const git = { runSync: () => { throw new Error('git fetch origin develop failed: timed out after 30000ms') } } as never
    expect(() => runUpdateTick(git, { repo: dir, liveDir: dir })).toThrow()
    expect(readUpdaterTick(dir)?.error).toContain('timed out after 30000ms')
  })
})

// #2061: after a successful build the updater also kickstarts the hub and agent jobs, but only the ones launchd has loaded.
describe('updateLive kickstarts the hub and agent jobs (#2061)', () => {
  const OLD = 'b'.repeat(40)
  const scripted = () =>
    scriptedGit({
      'fetch origin develop': {},
      'rev-parse origin/develop': { stdout: `${SHA}\n` },
      [`checkout --detach --force ${SHA}`]: {},
    })

  /** A launchctl stand-in: it logs its arguments, `print` exits 0 only for the labels in `loaded`, and `kickstart` always exits 0. */
  function fakeLaunchctl(loaded: string[]): { command: string; calls: () => string[] } {
    const dir = realTmpDir('picker-update-launchctl-')
    const log = join(dir, 'calls.log')
    const script = join(dir, 'launchctl')
    const cases = loaded.map((label) => `*/${label}) exit 0 ;;`).join(' ')
    writeFileSync(script, `#!/bin/sh\necho "$@" >> '${log}'\nif [ "$1" = print ]; then case "$2" in ${cases} *) exit 113 ;; esac; fi\nexit 0\n`, { mode: 0o755 })
    return { command: script, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((line) => line !== '') : []) }
  }

  const labels = ['com.docketship.docketship-hub', 'com.docketship.docketship-agent']

  it('kickstarts -k each loaded label after a successful build, and skips a label launchctl does not know', () => {
    const launchctl = fakeLaunchctl([labels[0] ?? ''])
    const result = updateLive(scripted(), { repo: '/repo', quietMs: 0, liveDir: liveDirWith(OLD), build: 'true', kickstart: { launchctl: launchctl.command, labels, uid: 501 } })
    expect(result.status).toBe('built')
    expect(launchctl.calls()).toEqual([
      `print gui/501/${labels[0]}`,
      `kickstart -k gui/501/${labels[0]}`,
      `print gui/501/${labels[1]}`,
    ])
  })

  it('kickstarts every loaded label', () => {
    const launchctl = fakeLaunchctl(labels)
    const result = updateLive(scripted(), { repo: '/repo', quietMs: 0, liveDir: liveDirWith(OLD), build: 'true', kickstart: { launchctl: launchctl.command, labels, uid: 501 } })
    expect(result.status).toBe('built')
    expect(launchctl.calls()).toEqual([`print gui/501/${labels[0]}`, `kickstart -k gui/501/${labels[0]}`, `print gui/501/${labels[1]}`, `kickstart -k gui/501/${labels[1]}`])
  })

  // docketship#3633: the default targets, run through a build, restart the frame job when it is loaded and leave it alone when it is not.
  it('kickstarts the wall frame job after a successful build when it is loaded, and not when it is absent', () => {
    const agentsDir = realTmpDir('agents-')
    writeFileSync(join(agentsDir, 'com.example.docketship-frame.plist'), '')
    const targets = defaultKickstart(501, agentsDir).labels
    const run = (loaded: string[]) => {
      const launchctl = fakeLaunchctl(loaded)
      const result = updateLive(scripted(), { repo: '/repo', quietMs: 0, liveDir: liveDirWith(OLD), build: 'true', kickstart: { launchctl: launchctl.command, labels: targets, uid: 501 } })
      expect(result.status).toBe('built')
      return launchctl.calls().filter((line) => line.startsWith('kickstart') && line.includes('docketship-frame'))
    }
    expect(run(['com.docketship.docketship-frame'])).toEqual(['kickstart -k gui/501/com.docketship.docketship-frame'])
    expect(run(['com.example.docketship-frame'])).toEqual(['kickstart -k gui/501/com.example.docketship-frame'])
    expect(run(['com.docketship.docketship-hub'])).toEqual([])
  })

  it('runs no launchctl at all when the build failed', () => {
    const launchctl = fakeLaunchctl(labels)
    const result = updateLive(scripted(), { repo: '/repo', quietMs: 0, liveDir: liveDirWith(OLD), build: 'exit 1', kickstart: { launchctl: launchctl.command, labels, uid: 501 } })
    expect(result.status).toBe('build-failed')
    expect(launchctl.calls()).toEqual([])
  })

  it('runs no launchctl when the sha is already built', () => {
    const launchctl = fakeLaunchctl(labels)
    const kickstart = { launchctl: launchctl.command, labels, uid: 501 }
    expect(updateLive(scripted(), { repo: '/repo', quietMs: 0, liveDir: liveDirWith(SHA), build: 'true', kickstart }).status).toBe('up-to-date')
    expect(launchctl.calls()).toEqual([])
  })

  it('keeps the update when a kickstart itself fails', () => {
    const dir = realTmpDir('picker-update-launchctl-')
    const script = join(dir, 'launchctl')
    writeFileSync(script, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const liveDir = liveDirWith(OLD)
    // `print` exits 1, so nothing counts as loaded and nothing is kickstarted; the build still records.
    expect(updateLive(scripted(), { repo: '/repo', quietMs: 0, liveDir, build: 'true', kickstart: { launchctl: script, labels, uid: 501 } }).status).toBe('built')
    expect(readFileSync(join(liveDir, ...BUILT_SHA), 'utf8').trim()).toBe(SHA)
  })
})
