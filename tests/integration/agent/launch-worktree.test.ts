// docketship#2231: the agent prepares a `new` worktree on its own machine as the bridge does (`src/launch/start.ts` placeWorktree: prepareWorktree, writeThreadMarker, the reuse of a
// worktree that holds a branch, the quarantine of a leftover directory, the refusal of a worktree a live thread holds) and reports the launch record in its reply.
// Git runs in temp dirs; T3 is a fake client. The launch command is the hub's `launch` with the additive `prepare`, `threadId` and `launch` fields.
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HubToAgentSchema, type AgentLinkThread, type HubToAgentMessage } from '@docketship/contracts'
import { describe, expect, it } from 'vitest'
import { CommandError, createT3Commands } from '../../../packages/agent/src/index.js'
import { nodeGitRunner } from '../../../src/producer/common/git.js'
import { git } from '../../helpers/git-fixture.js'
import { realTmpDir } from '../../helpers/tmp.js'
import { fakeClient } from './agent-fixture.js'

const NOW = '2026-11-06T12:00:00.000Z'
const REPO = 'acme/app'
const SUBJECT = 'story:acme/app#7'
const THREAD_ID = `dk.${Buffer.from(SUBJECT).toString('base64url')}.0001`

type Launch = Extract<HubToAgentMessage, { kind: 'launch' }>
const launchOf = (extra: Partial<Launch['worktree'] & { strategy: 'new' }> = {}, rest: Partial<Launch> = {}): Launch =>
  ({
    v: 1, kind: 'launch', requestId: 'req-1', threadId: THREAD_ID, title: 'Story 7', brief: 'do story 7', modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' },
    worktree: { strategy: 'new', baseBranch: 'main', branch: 'story/7-story-7', prepare: { repo: REPO, id: '7', title: 'Story 7', branchPrefix: 'story' }, ...extra },
    launch: { subjectKey: SUBJECT, kind: 'start' },
    ...rest,
  }) as Launch

function setup(options: { held?: AgentLinkThread[]; checkout?: boolean; projects?: 'match' | 'none'; createFails?: boolean; projectRoot?: (checkout: string) => string; shellThreads?: (checkout: string) => Array<Record<string, unknown>>; git?: ReturnType<typeof nodeGitRunner> } = {}) {
  const checkout = realTmpDir('agent-checkout-')
  const stateDir = realTmpDir('agent-state-')
  git(checkout, 'init', '-q', '-b', 'main')
  writeFileSync(join(checkout, 'README.md'), 'hello\n')
  git(checkout, 'add', '.')
  git(checkout, 'commit', '-q', '-m', 'seed')
  const { client: base, calls } = fakeClient('thr-from-t3')
  // The agent's own T3: its projects (the checkout's, unless the test says T3 has none) and the project it registers.
  const created: Array<{ projectId: string; workspaceRoot: string }> = []
  const client = {
    ...base,
    // T3's shell lists the projects it holds (the checkout's, unless the test says none) and every project registered since, and the threads the test names.
    shell: async () => ({ projects: [...(options.projects === 'none' ? [] : [{ id: 'proj-local', workspaceRoot: (options.projectRoot ?? ((c: string) => c))(checkout) }]), ...created.map((c) => ({ id: c.projectId, workspaceRoot: c.workspaceRoot }))], threads: options.shellThreads?.(checkout) ?? [] }),
    createProject: async (input: { projectId: string; workspaceRoot: string }) => {
      if (options.createFails === true) throw new Error('T3 refused project.create')
      // T3 takes a moment to register a project, so two launches that both read the shell before either's create lands would both create.
      await new Promise((resolve) => setTimeout(resolve, 30))
      created.push({ projectId: input.projectId, workspaceRoot: input.workspaceRoot })
      return { id: input.projectId, workspaceRoot: input.workspaceRoot }
    },
  } as unknown as Parameters<typeof createT3Commands>[0]['client']
  const warnings: string[] = []
  const commands = createT3Commands({
    client, newId: (() => { let n = 0; return () => `generated-id-${++n}` })(), openThread: async () => {}, environmentId: () => null, warn: (m) => warnings.push(m),
    // The agent's checkout of a repo (its registry's project path) and the git it runs there.
    worktrees: { git: options.git ?? nodeGitRunner(), checkoutFor: (repo) => (options.checkout === false || repo !== REPO ? undefined : checkout), stateDir, now: () => NOW },
  } as Parameters<typeof createT3Commands>[0])
  const known = new Map((options.held ?? []).map((t) => [t.threadId, t]))
  return { checkout, stateDir, calls, commands, known, warnings, created }
}

const worktreeOf = (checkout: string, name: string): string => join(checkout, '.worktrees', name)

describe('docketship#2231: the agent\'s launch handler prepares a new worktree', () => {
  it('creates the worktree and branch, writes the thread marker, and launches into that worktree under the hub\'s thread id', async () => {
    const t = setup()
    const result = await t.commands.run(launchOf(), t.known)
    expect(result.threadId).toBe('thr-from-t3')
    const [launched] = t.calls.launch
    expect(launched).toMatchObject({ threadId: THREAD_ID, projectId: 'proj-local', branch: 'story/7-story-7', text: 'do story 7' })
    // The thread runs in the worktree this machine made; T3 makes no worktree of its own.
    expect(launched).not.toHaveProperty('newWorktree')
    const dir = (launched as { worktreePath?: string }).worktreePath ?? ''
    expect(dir.startsWith(join(t.checkout, '.worktrees'))).toBe(true)
    expect(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('story/7-story-7')
    // BRIEF-8: one JSON line in the git dir, outside the working tree.
    const gitDir = git(dir, 'rev-parse', '--absolute-git-dir')
    expect(JSON.parse(readFileSync(join(gitDir, 'docketship-thread'), 'utf8').trim())).toEqual({ id: '7', action: 'start', writtenAt: NOW })
  })

  it('reports the launch record in its result, in-flight fields included', async () => {
    const t = setup()
    const result = (await t.commands.run(launchOf(), t.known)) as { threadId?: string; launch?: Record<string, unknown> }
    expect(result.launch).toMatchObject({ threadId: 'thr-from-t3', subjectKey: SUBJECT, kind: 'start', commandId: 'req-1', branch: 'story/7-story-7', attempts: 1, step: 'thread', errorCode: null, errorText: null, createdAt: NOW, attemptedAt: NOW, sentAt: NOW })
  })

  it('names the marker action after the branch prefix, as the bridge does for every launch op but Start', async () => {
    const t = setup()
    await t.commands.run(launchOf({ branch: 'review/7-story-7', prepare: { repo: REPO, id: '7', title: 'Story 7', branchPrefix: 'review' } }), t.known)
    const dir = (t.calls.launch[0] as { worktreePath?: string }).worktreePath ?? ''
    expect(JSON.parse(readFileSync(join(git(dir, 'rev-parse', '--absolute-git-dir'), 'docketship-thread'), 'utf8').trim())).toMatchObject({ action: 'review' })
  })

  it('reuses the worktree a branch already holds, creating nothing', async () => {
    const t = setup()
    await t.commands.run(launchOf(), t.known)
    expect((t.calls.launch[0] as { worktreePath?: string }).worktreePath).toContain(join(t.checkout, '.worktrees'))
    const before = git(t.checkout, 'worktree', 'list', '--porcelain')
    await t.commands.run(launchOf({}, { requestId: 'req-2' }), t.known)
    expect(git(t.checkout, 'worktree', 'list', '--porcelain')).toBe(before)
    expect((t.calls.launch[1] as { worktreePath?: string }).worktreePath).toBe((t.calls.launch[0] as { worktreePath?: string }).worktreePath)
  })

  it('moves a leftover directory git does not register to the quarantine, then makes the worktree', async () => {
    const t = setup()
    const dir = worktreeOf(t.checkout, '7-story-7')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'leftover.txt'), 'old\n')
    await t.commands.run(launchOf(), t.known)
    const quarantine = join(t.stateDir, 'worktree-quarantine')
    expect(readdirSync(quarantine)).toHaveLength(1)
    expect(existsSync(join(quarantine, readdirSync(quarantine)[0] ?? '', 'leftover.txt'))).toBe(true)
    expect(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('story/7-story-7')
  })

  it('refuses with conflict, launching nothing, when a live thread T3 lists holds the registered worktree', async () => {
    let live = false
    const t = setup({ shellThreads: (checkout) => (live ? [{ id: 'thr-live', projectId: 'proj-local', worktreePath: join(checkout, '.worktrees', '7-story-7'), branch: null, archivedAt: null, settledAt: null }] : []) })
    await t.commands.run(launchOf(), t.known)
    // Detach the worktree, as a settled thread leaves it, then T3 lists a live thread bound to it. The agent holds no thread of it in `known`.
    const dir = (t.calls.launch[0] as { worktreePath?: string }).worktreePath ?? ''
    git(dir, 'checkout', '-q', '--detach')
    live = true
    await expect(t.commands.run(launchOf({}, { requestId: 'req-3' }), new Map())).rejects.toMatchObject({ name: 'CommandError', code: 'conflict' })
    expect(t.calls.launch).toHaveLength(1)
  })

  it('refuses with invalid when the agent has no checkout of the repo', async () => {
    const t = setup({ checkout: false })
    await expect(t.commands.run(launchOf(), t.known)).rejects.toBeInstanceOf(CommandError)
    await expect(t.commands.run(launchOf(), t.known)).rejects.toMatchObject({ code: 'invalid' })
    expect(t.calls.launch).toEqual([])
  })

  it('finds the T3 project whose workspaceRoot is the checkout, with no projectId on the command, and registers none', async () => {
    const t = setup()
    await t.commands.run(launchOf(), t.known)
    expect(t.created).toEqual([])
  })

  it('registers the checkout as a T3 project when T3 has none, and launches into it', async () => {
    const t = setup({ projects: 'none' })
    await t.commands.run(launchOf(), t.known)
    expect(t.created).toHaveLength(1)
    expect(t.created[0]).toMatchObject({ workspaceRoot: t.checkout })
    expect(t.calls.launch[0]).toMatchObject({ projectId: t.created[0]?.projectId })
  })

  it('answers t3-unreachable with the reason when T3 refuses to register the project, and prepares no worktree', async () => {
    const t = setup({ projects: 'none', createFails: true })
    await expect(t.commands.run(launchOf(), t.known)).rejects.toMatchObject({ code: 't3-unreachable', message: expect.stringContaining('T3 refused project.create') as string })
    expect(t.calls.launch).toEqual([])
    // The worktree made before the project failed is removed again: nothing is left registered.
    expect(git(t.checkout, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '))).toHaveLength(1)
  })

  it('registers one T3 project when two launches for a new repo run at once', async () => {
    const t = setup({ projects: 'none' })
    await Promise.all([
      t.commands.run(launchOf(), t.known),
      t.commands.run(launchOf({ branch: 'story/8-story-8', prepare: { repo: REPO, id: '8', title: 'Story 8', branchPrefix: 'story' } }, { requestId: 'req-8' }), t.known),
    ])
    expect(t.created).toHaveLength(1)
    expect(t.calls.launch).toHaveLength(2)
    expect(new Set(t.calls.launch.map((c) => c.projectId)).size).toBe(1)
  })

  // docketship#4406: git dies reading `.git/worktrees/<other>/commondir` when another add has created that file but not yet written it. A `-b` add has made its branch by then.
  it('launches both when the second worktree add dies on the first add\'s half-written commondir', async () => {
    const real = nodeGitRunner()
    let firstAddStarted!: () => void
    const started = new Promise<void>((resolve) => { firstAddStarted = resolve })
    let failed = 0
    const racing: ReturnType<typeof nodeGitRunner> = {
      runSync: (args, cwd, opts) => real.runSync(args, cwd, opts),
      run: async (args, cwd, opts) => {
        if (args[0] === 'worktree' && args[1] === 'add' && args.includes('story/7-story-7')) firstAddStarted()
        if (args[0] === 'worktree' && args[1] === 'add' && args.includes('story/8-story-8') && failed === 0) {
          failed++
          await started
          await real.run(['branch', 'story/8-story-8', 'refs/heads/main'], cwd)
          throw new Error(`git ${args.join(' ')} failed\nfatal: failed to read .git/worktrees/7-story-7/commondir: Undefined error: 0`)
        }
        return real.run(args, cwd, opts)
      },
    }
    const t = setup({ projects: 'none', git: racing })
    await Promise.all([
      t.commands.run(launchOf(), t.known),
      t.commands.run(launchOf({ branch: 'story/8-story-8', prepare: { repo: REPO, id: '8', title: 'Story 8', branchPrefix: 'story' } }, { requestId: 'req-8' }), t.known),
    ])
    expect(failed).toBe(1)
    expect(t.calls.launch).toHaveLength(2)
    expect(git(worktreeOf(t.checkout, '8-story-8'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('story/8-story-8')
  })

  it('deletes the branch a half-written-commondir failure made when the launch then fails to register its project', async () => {
    const real = nodeGitRunner()
    let failed = 0
    const racing: ReturnType<typeof nodeGitRunner> = {
      runSync: (args, cwd, opts) => real.runSync(args, cwd, opts),
      run: async (args, cwd, opts) => {
        if (args[0] === 'worktree' && args[1] === 'add' && failed === 0) {
          failed++
          await real.run(['branch', 'story/7-story-7', 'refs/heads/main'], cwd)
          throw new Error(`git ${args.join(' ')} failed\nfatal: failed to read .git/worktrees/6-story-6/commondir: Undefined error: 0`)
        }
        return real.run(args, cwd, opts)
      },
    }
    const t = setup({ projects: 'none', createFails: true, git: racing })
    await expect(t.commands.run(launchOf(), t.known)).rejects.toBeInstanceOf(CommandError)
    expect(failed).toBe(1)
    expect(git(t.checkout, 'branch', '--list', 'story/7-story-7')).toBe('')
  })

  it('finds the project when T3 names the checkout through a symlink, with a trailing slash', async () => {
    const link = join(realTmpDir('agent-link-'), 'checkout-link')
    let made = false
    const t = setup({ projectRoot: (checkout) => { if (!made) symlinkSync(checkout, link); made = true; return `${link}/` } })
    await t.commands.run(launchOf(), t.known)
    expect(t.created).toEqual([])
    expect(t.calls.launch[0]).toMatchObject({ projectId: 'proj-local' })
  })

  it('finds the project when T3 spells the checkout in another case on a case-insensitive volume', async () => {
    const t = setup({ projectRoot: (checkout) => (process.platform === 'darwin' || process.platform === 'win32' ? checkout.toUpperCase() : checkout) })
    await t.commands.run(launchOf(), t.known)
    expect(t.created).toEqual([])
  })

  it('registers no T3 project when the worktree cannot be prepared', async () => {
    const t = setup({ projects: 'none' })
    await expect(t.commands.run(launchOf({ baseBranch: 'no-such-branch' }), t.known)).rejects.toBeInstanceOf(CommandError)
    expect(t.created).toEqual([])
    expect(t.calls.launch).toEqual([])
  })

  it('leaves a launch with no `prepare` as before: T3 makes the worktree', async () => {
    const t = setup()
    await t.commands.run(launchOf({ prepare: undefined }, { projectId: 'proj-1' }), t.known)
    expect(t.calls.launch[0]).toMatchObject({ projectId: 'proj-1', newWorktree: { baseRef: 'main', branch: 'story/7-story-7', startFromOrigin: true } })
    expect(existsSync(join(t.checkout, '.worktrees'))).toBe(false)
  })
})

// docketship#2315: the hub's cause-cleared probe asks the agent whether a failed launch's worktree path is clear (no directory git does not register), as the bridge's `worktreeClearIds` reads it.
describe('docketship#2315: the worktree-clear command', () => {
  const clearOf = (extra: Record<string, unknown> = {}) => ({ v: 1, kind: 'worktree-clear', requestId: 'req-clear', repo: REPO, id: '7', title: 'Story 7', ...extra }) as unknown as Launch

  it('names its kind in the hello so the hub sends it only to an agent that serves it', () => {
    expect(setup().commands.kinds).toContain('worktree-clear')
  })

  it('reports a path with no directory as clear', async () => {
    const t = setup()
    await expect(t.commands.run(clearOf(), t.known)).resolves.toEqual({ worktreeClear: true })
  })

  it('reports a leftover directory git does not register as not clear, and touches nothing', async () => {
    const t = setup()
    const dir = worktreeOf(t.checkout, '7-story-7')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'leftover.txt'), 'old\n')
    await expect(t.commands.run(clearOf(), t.known)).resolves.toEqual({ worktreeClear: false })
    expect(existsSync(join(dir, 'leftover.txt'))).toBe(true)
  })

  it('reports a worktree git registers as clear', async () => {
    const t = setup()
    await t.commands.run(launchOf(), t.known)
    await expect(t.commands.run(clearOf(), t.known)).resolves.toEqual({ worktreeClear: true })
  })

  it('fails not-found when the registry names no checkout of the repo', async () => {
    const t = setup({ checkout: false })
    await expect(t.commands.run(clearOf(), t.known)).rejects.toMatchObject({ code: 'not-found' })
  })
})

// docketship#3811: the hub's Fix pick asks the agent whether the worktree that holds a PR's head branch has uncommitted edits. The agent finds the worktree with `git worktree list --porcelain`,
// as `prepareWorktree` does for a Fix target, and runs `git status --porcelain` there. Nothing on disk changes.
describe('docketship#3811: the worktree-dirty command', () => {
  const dirtyOf = (extra: Record<string, unknown> = {}) => ({ v: 1, kind: 'worktree-dirty', requestId: 'req-dirty', repo: REPO, branch: 'story/7-story-7', ...extra }) as unknown as Launch

  it('names its kind in the hello so the hub sends it only to an agent that serves it', () => {
    expect(setup().commands.kinds).toContain('worktree-dirty')
  })

  it('answers clean for a branch no worktree holds', async () => {
    const t = setup()
    await expect(t.commands.run(dirtyOf(), t.known)).resolves.toEqual({ worktreeDirty: false })
  })

  it('answers clean for a worktree with no uncommitted edits', async () => {
    const t = setup()
    await t.commands.run(launchOf(), t.known)
    await expect(t.commands.run(dirtyOf(), t.known)).resolves.toEqual({ worktreeDirty: false })
  })

  it('answers dirty for a worktree with an uncommitted edit, and leaves the file alone', async () => {
    const t = setup()
    await t.commands.run(launchOf(), t.known)
    const file = join(worktreeOf(t.checkout, '7-story-7'), 'README.md')
    writeFileSync(file, 'edited\n')
    await expect(t.commands.run(dirtyOf(), t.known)).resolves.toEqual({ worktreeDirty: true })
    expect(readFileSync(file, 'utf8')).toBe('edited\n')
  })

  it('answers dirty for a worktree with only an untracked file', async () => {
    const t = setup()
    await t.commands.run(launchOf(), t.known)
    writeFileSync(join(worktreeOf(t.checkout, '7-story-7'), 'new.txt'), 'new\n')
    await expect(t.commands.run(dirtyOf(), t.known)).resolves.toEqual({ worktreeDirty: true })
  })

  it('fails not-found when the registry names no checkout of the repo', async () => {
    const t = setup({ checkout: false })
    await expect(t.commands.run(dirtyOf(), t.known)).rejects.toMatchObject({ code: 'not-found' })
  })
})

// docketship#5328: the hub asks about every held branch of one repo in one command, so the agent runs `git worktree list` once instead of once per branch.
describe('docketship#5328: the worktrees-dirty command', () => {
  const dirtiesOf = (branches: string[]) => ({ v: 1, kind: 'worktrees-dirty', requestId: 'req-dirties', repo: REPO, branches }) as unknown as Launch
  const launchStory = (t: ReturnType<typeof setup>, n: number) => {
    const subjectKey = `story:${REPO}#${n}`
    return t.commands.run(
      launchOf({ branch: `story/${n}-story-${n}`, prepare: { repo: REPO, id: String(n), title: `Story ${n}`, branchPrefix: 'story' } }, { requestId: `req-${n}`, threadId: `dk.${Buffer.from(subjectKey).toString('base64url')}.0001`, launch: { subjectKey, kind: 'start' } }),
      t.known,
    )
  }

  it('names its kind in the hello so the hub sends it only to an agent that serves it', () => {
    expect(setup().commands.kinds).toContain('worktrees-dirty')
  })

  it('lists no branch when no worktree holds any of them', async () => {
    const t = setup()
    await expect(t.commands.run(dirtiesOf(['story/7-story-7', 'story/8-story-8']), t.known)).resolves.toEqual({ dirtyBranches: [] })
  })

  it('lists only the branches whose worktree has an uncommitted edit, and leaves the file alone', async () => {
    const t = setup()
    await launchStory(t, 7)
    await launchStory(t, 8)
    await launchStory(t, 9)
    const file = join(worktreeOf(t.checkout, '8-story-8'), 'README.md')
    writeFileSync(file, 'edited\n')
    writeFileSync(join(worktreeOf(t.checkout, '9-story-9'), 'new.txt'), 'new\n')
    await expect(t.commands.run(dirtiesOf(['story/7-story-7', 'story/8-story-8', 'story/9-story-9', 'story/10-nothing']), t.known)).resolves.toEqual({ dirtyBranches: ['story/8-story-8', 'story/9-story-9'] })
    expect(readFileSync(file, 'utf8')).toBe('edited\n')
  })

  it('fails not-found when the registry names no checkout of the repo', async () => {
    const t = setup({ checkout: false })
    await expect(t.commands.run(dirtiesOf(['story/7-story-7']), t.known)).rejects.toMatchObject({ code: 'not-found' })
  })

  it('rejects a command with no branch', () => {
    expect(HubToAgentSchema.safeParse({ v: 1, kind: 'worktrees-dirty', requestId: 'r', repo: REPO, branches: [] }).success).toBe(false)
  })
})
