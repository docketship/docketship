import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ActionTarget as WorkOption } from '../../packages/hub/src/rows/action-target.js'
import { createLedger } from '../../src/launch/ledger.js'
import { launchPhase } from '../../src/launch/phase.js'
import { openSnapshotStore } from '../../src/producer/runtime/storage.js'
import { answerMessage, firstMessage } from '../../src/templates/briefs.js'
import { createStarter } from '../../src/launch/runners.js'
import { createDefaultLauncher } from '../../src/launch/default-launcher.js'
import type { RunnerRoute } from '../../src/launch/start.js'
import type { T3Client, T3Shell } from '../../src/t3/client.js'
import type { GitRunner } from '../../src/launch/worktree.js'
import { tmpDir } from '../helpers/tmp.js'
import { ROOT, option, sonnet, config, t3Of, fakeGit, starter, LAUNCH_NOW, startWithLedger, firstLaunch, reviewer, unblocker, answerer, NO_ROUTER, CONFIG_MODEL, TRIAGE_INSTRUCTION, issueOption } from '../helpers/start-fixtures.js'

// docketship#530: #517's own Start inserted the record at 12:44:54, ran step 4 for 68 s, and read `Start failed: not-listed` at 12:46:02.
describe('a Start whose step 4 outlasts the 60 s listed deadline (docketship#530)', () => {
  it('reads starting, not failed: not-listed, until 60 s after launchThread was sent', async () => {
    let clock = Date.parse(LAUNCH_NOW)
    const now = () => new Date(clock).toISOString()
    let n = 0
    const newId = () => `id-${++n}`
    const ledger = createLedger(openSnapshotStore(':memory:'))
    const { t3, launched } = t3Of()
    // `git worktree add` takes 68 s on the clock, and T3 never lists the thread. The admit's shell read and step 4's share one read (#627).
    const git: GitRunner = {
      ...fakeGit(),
      run: async (args, cwd, options) => {
        if (args[0] === 'worktree' && args[1] === 'add') clock += 68_000
        return fakeGit().run(args, cwd, options)
      },
    }
    const launcher = createDefaultLauncher({ t3, now, newId, ledger })
    const run = createStarter({ t3, config, git, newId, now, sleep: async () => undefined, launcher, timing: () => undefined }, 'story')
    const insertedAt = clock
    await run(option)
    const record = ledger.get(firstLaunch(launched).threadId)
    if (record === undefined) throw new Error('no launch record')
    expect(record.attemptedAt).toBe(new Date(insertedAt).toISOString())
    expect(Date.parse(record.sentAt ?? '') - Date.parse(record.attemptedAt)).toBeGreaterThanOrEqual(68_000)
    const unlisted = new Map()
    const sentMs = Date.parse(record.sentAt ?? '')
    // More than 60 s after the insert, but not yet 60 s after the send.
    expect(launchPhase(record, unlisted, Date.parse(record.attemptedAt) + 61_000)).toEqual({ kind: 'starting', listed: false })
    expect(launchPhase(record, unlisted, sentMs + 59_999)).toEqual({ kind: 'starting', listed: false })
    expect(launchPhase(record, unlisted, sentMs + 60_000)).toMatchObject({ kind: 'failed', code: 'not-listed' })
  })
})

// PICKER-66: a settled or archived thread on the worktree no longer blocks Answer, Review or Unblock.
describe.each([
  { name: 'createAnswerer', run: (t3: T3Client) => answerer(t3), extra: { questions: ['q1'] } },
  { name: 'createReviewer', run: (t3: T3Client) => reviewer(t3), extra: { prUrl: 'https://github.com/x/y/pull/9' } },
  { name: 'createUnblocker', run: (t3: T3Client) => unblocker(t3), extra: { status: 'blocked' as const, blockedReason: 'after: EP-2' } },
])('$name with an earlier thread on the worktree (PICKER-66)', ({ run, extra }) => {
  function withThread(thread: { settledAt?: string | null; archivedAt?: string | null }) {
    const root = tmpDir('start-unit-')
    const worktreePath = `${root}/.worktrees/ep-1-login-retry`
    mkdirSync(worktreePath, { recursive: true })
    writeFileSync(join(worktreePath, '.git'), 'gitdir: /unused\n') // a real worktree holds a .git entry (#1928)
    const fake = t3Of({
      shell: async () => ({
        projects: [{ id: 'proj-1', workspaceRoot: root }],
        threads: [{ id: 'thread-old', projectId: 'proj-1', worktreePath, ...thread }],
      }),
    })
    return { ...fake, opt: { ...option, project: root, ...extra } }
  }

  it('launches a new thread when the earlier thread has settledAt set', async () => {
    const { t3, launched, opt } = withThread({ settledAt: '2026-10-06T12:00:00.000Z', archivedAt: null })
    const result = await run(t3)(opt)
    expect(result.existing).toBeUndefined()
    expect(launched).toHaveLength(1)
  })

  it('launches a new thread when the earlier thread has archivedAt set', async () => {
    const { t3, launched, opt } = withThread({ settledAt: null, archivedAt: '2026-10-06T12:00:00.000Z' })
    const result = await run(t3)(opt)
    expect(result.existing).toBeUndefined()
    expect(launched).toHaveLength(1)
  })

  it('returns the live earlier thread with existing: true and launches nothing', async () => {
    const { t3, launched, opt } = withThread({ settledAt: null, archivedAt: null })
    await expect(run(t3)(opt)).resolves.toEqual({ threadId: 'thread-old', existing: true })
    expect(launched).toEqual([])
  })
})

// #285: Start launches a fresh thread when the only thread on the worktree is settled, and reuses a live one.
describe('a Start reads the T3 shell once before launchThread (#627)', () => {
  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

  /** A fake T3 whose shell read takes `readMs`, counting reads and recording how many had started when `launchThread` was called. */
  function slowShell(readMs: number, threads: T3Shell['threads'] = [], root = ROOT) {
    const { t3, launched } = t3Of({ shell: async () => ({ projects: [{ id: 'proj-1', workspaceRoot: root }], threads }) })
    const counts = { reads: 0, readsAtLaunch: -1 }
    const base = t3.shell
    t3.shell = async () => {
      counts.reads += 1
      await pause(readMs)
      return base()
    }
    const baseLaunch = t3.launchThread
    t3.launchThread = async (input) => {
      counts.readsAtLaunch = counts.reads
      return baseLaunch(input)
    }
    return { t3, launched, counts }
  }

  it('starts one shell read for a fresh worktree', async () => {
    const { t3, launched, counts } = slowShell(150)
    const { run } = startWithLedger(t3)
    await run(option)
    expect(launched).toHaveLength(1)
    expect(counts.readsAtLaunch).toBe(1)
  })

  it('starts one shell read when the worktree directory exists and a settled thread is on it', async () => {
    const root = tmpDir('start-unit-')
    const worktreePath = `${root}/.worktrees/ep-1-login-retry`
    mkdirSync(worktreePath, { recursive: true })
    writeFileSync(join(worktreePath, '.git'), 'gitdir: /unused\n') // a real worktree holds a .git entry (#1928)
    const { t3, launched, counts } = slowShell(150, [{ id: 'thread-old', projectId: 'proj-1', worktreePath, settledAt: '2026-10-06T12:00:00.000Z', archivedAt: null }], root)
    const { run } = startWithLedger(t3)
    await run({ ...option, project: root })
    expect(launched).toHaveLength(1)
    expect(counts.readsAtLaunch).toBe(1)
  })

  it('reads the shell again after launchThread to see the new thread listed', async () => {
    const { t3, counts } = slowShell(20)
    const { run } = startWithLedger(t3)
    await run(option)
    expect(counts.reads).toBe(2)
  })

  it('does not share a shell read between two Starts', async () => {
    const { t3, counts } = slowShell(20)
    const { run } = startWithLedger(t3)
    await run(option)
    await run({ ...option, id: 'prediction:EP:EP-2', url: 'https://github.com/example-org/example-app/issues/2' })
    expect(counts.reads).toBe(4)
  })
})

describe('createStarter with an earlier thread on the worktree (#285)', () => {
  const SETTLED_AT = '2026-10-06T12:00:00.000Z'
  function withThread(thread: { settledAt?: string | null; archivedAt?: string | null }) {
    const root = tmpDir('start-unit-')
    const worktreePath = `${root}/.worktrees/ep-1-login-retry`
    mkdirSync(worktreePath, { recursive: true })
    writeFileSync(join(worktreePath, '.git'), 'gitdir: /unused\n') // a real worktree holds a .git entry (#1928)
    const fake = t3Of({
      shell: async () => ({
        projects: [{ id: 'proj-1', workspaceRoot: root }],
        threads: [{ id: 'thread-old', projectId: 'proj-1', worktreePath, ...thread }],
      }),
    })
    return { ...fake, opt: { ...option, project: root } }
  }

  it('launches a new thread on the worktree when the only thread is settled and unarchived', async () => {
    const { t3, launched, opt } = withThread({ settledAt: SETTLED_AT, archivedAt: null })
    const result = await starter(t3)(opt)
    expect(result).not.toHaveProperty('existing')
    expect(launched).toHaveLength(1)
    expect(result.threadId).toBe(firstLaunch(launched).threadId)
    expect(result.threadId).toMatch(/^dk\./)
    expect(result.threadId).not.toBe('thread-old')
    expect(launched[0]?.worktreePath).toContain('.worktrees/ep-1-login-retry')
  })

  it('returns the live thread with existing: true and launches nothing', async () => {
    const { t3, launched, opt } = withThread({ settledAt: null, archivedAt: null })
    await expect(starter(t3)(opt)).resolves.toEqual({ threadId: 'thread-old', existing: true, ...NO_ROUTER })
    expect(launched).toEqual([])
  })

  it('lists the settled thread under History in the new thread\'s first message', async () => {
    const { t3, launched, opt } = withThread({ settledAt: SETTLED_AT, archivedAt: null })
    const history = vi.fn(() => [{ threadId: 'thread-old', title: 'Earlier Start', finalText: 'Stopped at the test.' }])
    let n = 0
    const run = createStarter({ t3, config, git: fakeGit(), newId: () => `id-${++n}`, now: () => '2026-10-09T12:00:00.000Z', sleep: async () => undefined, threads: { record: vi.fn(), history } }, 'story')
    await run(opt)
    expect(launched).toHaveLength(1)
    expect(launched[0]?.text).toContain('- thread-old "Earlier Start": Stopped at the test.')
  })
})

describe('createStarter runner routing (SPEND-8)', () => {
  function routed(
    t3: T3Client,
    git: GitRunner,
    route: RunnerRoute,
  ) {
    let n = 0
    return createStarter({
      t3,
      config,
      git,
      newId: () => `id-${++n}`,
      now: () => '2026-10-06T12:00:00.000Z',
      route: async () => route,
    }, 'story')
  }

  function recordingGit(script: (args: string[]) => { stdout: string; stderr: string } | undefined = () => undefined) {
    const calls: { args: string[]; cwd: string }[] = []
    const base = fakeGit()
    const git: GitRunner = {
      runSync() { throw new Error('this fake scripts run() only') },
      async run(args, cwd, ...rest) {
        calls.push({ args, cwd })
        return script(args) ?? base.run(args, cwd, ...rest)
      },
    }
    return { git, calls }
  }

  it('a local route launches the T3 thread and reports runner local with the policy reason', async () => {
    const { t3, launched } = t3Of()
    const { git } = recordingGit()
    const result = await routed(t3, git, { runner: 'local', reason: 'presence available' })(option)
    expect(launched).toHaveLength(1)
    expect(firstLaunch(launched).threadId).toMatch(/^dk\./)
    expect(result).toEqual({ threadId: firstLaunch(launched).threadId, model: CONFIG_MODEL, runner: 'local', reason: 'presence available' })
  })

  it('a Start launches the T3 thread, names the route reason, and pushes no branch', async () => {
    const { t3, launched } = t3Of()
    const { git, calls } = recordingGit()
    const result = await routed(t3, git, { runner: 'local', reason: 'launches run local' })(option)
    expect(result.runner).toBe('local')
    expect(result.reason).toBe('launches run local')
    expect(result).not.toHaveProperty('sessionUrl')
    expect(launched).toHaveLength(1)
    expect(firstLaunch(launched).threadId).toMatch(/^dk\./)
    expect(calls.some((c) => c.args[0] === 'push')).toBe(false)
  })

  it('#457: a Start for a cloud_when_away repo launches local whatever the presence says', async () => {
    const dir = tmpDir('start-runner-')
    const registryPath = join(dir, 'projects.json')
    const presencePath = join(dir, 'presence')
    writeFileSync(registryPath, JSON.stringify([{ name: 'prediction', dir: ROOT, cloud_when_away: true }]))
    for (const value of ['away', 'available']) {
      writeFileSync(presencePath, JSON.stringify({ value, ts: 0 }))
      const { t3, launched } = t3Of()
      let n = 0
      const starter = createStarter({ t3, config, git: recordingGit().git, newId: () => `id-${++n}`, now: () => '2026-10-07T12:00:00.000Z' }, 'story')
      const result = await starter(option)
      expect(launched).toHaveLength(1)
      expect(result).toMatchObject({ threadId: firstLaunch(launched).threadId, runner: 'local', reason: 'no router configured' })
    }
  })

  it('a Start returns the existing T3 thread for the story without launching (double-run guard)', async () => {
    const root = tmpDir('start-existing-')
    const worktreePath = `${root}/.worktrees/ep-1-login-retry`
    mkdirSync(worktreePath, { recursive: true })
    writeFileSync(join(worktreePath, '.git'), 'gitdir: /unused\n') // a real worktree holds a .git entry (#1928)
    const { t3, launched } = t3Of({
      shell: async () => ({ projects: [{ id: 'proj-1', workspaceRoot: root }], threads: [{ id: 'thread-existing', projectId: 'proj-1', worktreePath }] }),
    })
    const { git, calls } = recordingGit()
    const result = await routed(t3, git, { runner: 'local', reason: 'launches run local' })({ ...option, project: root })
    expect(result).toMatchObject({ threadId: 'thread-existing', existing: true, runner: 'local' })
    expect(launched).toEqual([])
    expect(calls.some((c) => c.args[0] === 'push')).toBe(false)
  })

  it('answer and review threads stay local and carry no runner fields', async () => {
    const { t3, launched } = t3Of()
    const result = await answerer(t3)({ ...option, questions: ['q1'] })
    expect(launched).toHaveLength(1)
    expect(firstLaunch(launched).threadId).toMatch(/^dk\./)
    expect(result).toEqual({ threadId: firstLaunch(launched).threadId })
  })
})

describe('createStarter model policy (#96)', () => {
  const FABLE = { instanceId: 'claudeAgent', model: 'claude-fable-5-1' }
  const SONNET_55 = { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' }

  function withPolicy(t3: T3Client, modelPolicy?: (root: string) => Promise<{ modelSelection: typeof FABLE; policyModel: string } | { reason: string }>) {
    let n = 0
    return createStarter({
      t3,
      config,
      git: fakeGit(),
      newId: () => `id-${++n}`,
      now: () => '2026-10-08T12:00:00.000Z',
      sleep: async () => undefined,
      ...(modelPolicy === undefined ? {} : { modelPolicy }),
    }, 'story')
  }

  it('launches the policy model when the request carries no override', async () => {
    const { t3, launched } = t3Of()
    const result = await withPolicy(t3, async () => ({ modelSelection: FABLE, policyModel: 'fable' }))(option)
    expect(launched[0]?.modelSelection).toEqual(FABLE)
    expect(result.model).toEqual({ ...FABLE, source: 'policy' })
  })

  it('launches the policy model for a different name', async () => {
    const { t3, launched } = t3Of()
    await withPolicy(t3, async () => ({ modelSelection: SONNET_55, policyModel: 'sonnet' }))(option)
    expect(launched[0]?.modelSelection).toEqual(SONNET_55)
  })

  it('launches an explicit override over the policy', async () => {
    const { t3, launched } = t3Of()
    const override = { instanceId: 'codex', model: 'gpt-5' }
    const result = await withPolicy(t3, async () => ({ modelSelection: FABLE, policyModel: 'fable' }))(option, { modelSelection: override })
    expect(launched[0]?.modelSelection).toEqual(override)
    expect(result.model).toEqual({ ...override, source: 'override' })
  })

  it('falls back to the config default when the policy has no model', async () => {
    const { t3, launched } = t3Of()
    const result = await withPolicy(t3, async () => ({ reason: 'no registry entry for x' }))(option)
    expect(launched[0]?.modelSelection).toEqual(sonnet.modelSelection)
    expect(result.model).toEqual({ ...sonnet.modelSelection, source: 'config', policyMiss: 'no registry entry for x' })
  })

  it('falls back to the config default when no policy is wired', async () => {
    const { t3 } = t3Of()
    expect((await withPolicy(t3)(option)).model?.source).toBe('config')
  })
})

// INBOX-5 (reqts/inbox-5-stale.md, "Reconfirm"): the first step of a thread started on a stale row.
describe('a stale row starts with a reconfirm', () => {
  const stale: WorkOption = { ...issueOption, status: 'stale' }
  const RECONFIRM_HEAD = 'This story is stale'
  const STALE_CLAUSE =
    'This goal is satisfied when EITHER the story status is `blocked` or `needs-input` and the final message names the reason and carries the AskUserQuestion call, OR the story status is `dropped` or `done` (set by a reconfirm exit), OR every item below holds:'

  it('firstMessage opens with the five checks in order, then the four exits', () => {
    const text = firstMessage(stale)
    expect(text.startsWith(RECONFIRM_HEAD)).toBe(true)
    const checks = ['Already done', 'Covered', 'Intent unchanged', 'Still accurate', 'blocker is still real']
    const positions = checks.map((check) => text.indexOf(check))
    expect(positions.every((at) => at >= 0)).toBe(true)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
    expect(text).toContain('PRs merged and the issues closed since')
    expect(text).toContain('VISION.md')
    expect(text).toContain('docketship issue-status example-org/example-app 42 ready --confirm')
    expect(text).toContain('docketship issue-status example-org/example-app 42 dropped --duplicate-of <M>')
    expect(text).toContain('docketship issue-status example-org/example-app 42 done --done-by <ref>')
    expect(text).toContain('docketship issue-status example-org/example-app 42 needs-input "<question>"')
  })

  it('the build steps follow the reconfirm, after the exits', () => {
    const text = firstMessage(stale)
    expect(text.indexOf('--confirm')).toBeLessThan(text.indexOf('Work story prediction:EP:EP-1'))
  })

  it('a row that is not stale gets no reconfirm', () => {
    for (const status of ['ready', 'blocked', 'needs-input'] as const) {
      expect(firstMessage({ ...issueOption, status })).not.toContain(RECONFIRM_HEAD)
    }
  })

  it('a stale row with a goal keeps /goal as its first line and puts the reconfirm right after the goal paragraph', () => {
    const text = firstMessage({ ...stale, goal: 'EP-1 is done' })
    expect(text.startsWith('/goal ')).toBe(true)
    expect(text.indexOf(RECONFIRM_HEAD)).toBeGreaterThan(0)
    expect(text.indexOf(RECONFIRM_HEAD)).toBeLessThan(text.indexOf('gh issue view'))
  })

  it('a stale row whose Done-when has a blank line keeps the whole /goal block intact, and the reconfirm follows it', () => {
    const goal = '- `cmd:` the first check\n\n- `test:` a check after a blank line'
    const text = firstMessage({ ...stale, goal })
    const block = `/goal ${STALE_CLAUSE}\n${goal} ${TRIAGE_INSTRUCTION}`
    expect(text.startsWith(block)).toBe(true)
    expect(text.indexOf(RECONFIRM_HEAD)).toBe(block.length + 2)
  })

  it('a stale row with a goal also accepts the story being dropped or done; a row that is not stale does not', () => {
    const goal = '- `cmd:` the first check'
    const first = firstMessage({ ...stale, goal }).split('\n')[0] ?? ''
    expect(first).toContain('`dropped` or `done`')
    expect(firstMessage({ ...issueOption, goal }).split('\n')[0]).not.toContain('`dropped`')
  })

  it('a stale row without a goal also tells the thread to accept dropped or done in its GOAL condition', () => {
    expect(firstMessage(stale)).toContain('`dropped` or `done`')
    expect(firstMessage(issueOption)).not.toContain('`dropped` or `done`')
  })

  it('offers the blocked and needs-input exits with --confirm, so the clock restarts when the story stays', () => {
    const text = firstMessage(stale)
    expect(text).toContain('docketship issue-status example-org/example-app 42 needs-input "<question>" --confirm')
    expect(text).toContain('docketship issue-status example-org/example-app 42 blocked "<reason>" --ref owner/repo#N --confirm')
  })

  it('answerMessage on a stale needs-input row opens with the reconfirm, then lists the questions', () => {
    const text = answerMessage({ ...stale, questions: ['Which DB?'] })
    expect(text.startsWith(RECONFIRM_HEAD)).toBe(true)
    expect(text.indexOf('Already done')).toBeLessThan(text.indexOf('1. Which DB?'))
    expect(text).toContain('docketship issue-status example-org/example-app 42 needs-input "<question>" --confirm')
    // The Pass exit goes on to the questions; it does not mark the story ready before they are answered.
    expect(text).toContain('Pass: go on to the questions below.')
  })

  it('answerMessage on a row that is not stale gets no reconfirm', () => {
    expect(answerMessage({ ...issueOption, status: 'needs-input', questions: ['Which DB?'] })).not.toContain(RECONFIRM_HEAD)
  })

  it('createStarter launches the thread with the reconfirm as its opening text', async () => {
    const { t3, launched } = t3Of()
    await starter(t3)(stale)
    expect(launched).toHaveLength(1)
    expect(launched[0]?.text.startsWith(RECONFIRM_HEAD)).toBe(true)
    expect(launched[0]?.text).toContain('Already done')
  })
})
