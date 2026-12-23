// docketship#2292: the agent clones a repo its registry has no checkout for into its clones directory and launches in a worktree of that clone, as the bridge does on a fresh
// machine (src/clones.ts, fresh-machine.git.test.ts). Git runs in temp dirs; the remote is a local repo; T3 is a fake client.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HubToAgentMessage } from '@docketship/contracts'
import { describe, expect, it } from 'vitest'
import { CommandError, createT3Commands } from '../../../packages/agent/src/index.js'
import { nodeGitRunner } from '../../../src/producer/common/git.js'
import { git } from '../../helpers/git-fixture.js'
import { realTmpDir } from '../../helpers/tmp.js'
import { fakeClient } from './agent-fixture.js'

const NOW = '2026-11-06T12:00:00.000Z'
const REPO = 'acme/alpha'
const SUBJECT = 'story:acme/alpha#7'
type Launch = Extract<HubToAgentMessage, { kind: 'launch' }>
const launchOf = (requestId: string, repo = REPO): Launch =>
  ({
    v: 1, kind: 'launch', requestId, threadId: `dk.${Buffer.from(SUBJECT).toString('base64url')}.0001`, title: 'Story 7', brief: 'do story 7', modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' },
    worktree: { strategy: 'new', baseBranch: 'main', branch: 'story/7-story-7', prepare: { repo, id: '7', title: 'Story 7', branchPrefix: 'story' } },
    launch: { subjectKey: SUBJECT, kind: 'start' },
  }) as Launch

function setup(options: { cloneUrl?: (repo: string) => string; noClones?: boolean; checkout?: string } = {}) {
  const remote = realTmpDir('agent-remote-')
  git(remote, 'init', '-q', '-b', 'main')
  writeFileSync(join(remote, 'README.md'), 'hello\n')
  git(remote, 'add', '.')
  git(remote, 'commit', '-q', '-m', 'seed')
  const stateDir = realTmpDir('agent-clone-state-')
  const clonesDir = join(stateDir, 'clones')
  const { client: base, calls } = fakeClient('thr-from-t3')
  const created: Array<{ projectId: string; workspaceRoot: string }> = []
  const client = {
    ...base,
    shell: async () => ({ projects: created.map((c) => ({ id: c.projectId, workspaceRoot: c.workspaceRoot })), threads: [] }),
    createProject: async (input: { projectId: string; workspaceRoot: string }) => {
      created.push({ projectId: input.projectId, workspaceRoot: input.workspaceRoot })
      return { id: input.projectId, workspaceRoot: input.workspaceRoot }
    },
  } as unknown as Parameters<typeof createT3Commands>[0]['client']
  const commands = createT3Commands({
    client, newId: (() => { let n = 0; return () => `generated-id-${++n}` })(), openThread: async () => {}, environmentId: () => null, warn: () => {},
    worktrees: { git: nodeGitRunner(), checkoutFor: () => options.checkout, stateDir, now: () => NOW, ...(options.noClones === true ? {} : { clonesDir, cloneUrl: options.cloneUrl ?? (() => remote) }) },
  } as Parameters<typeof createT3Commands>[0])
  return { remote, clonesDir, calls, commands, created, known: new Map() }
}

describe('docketship#2292: a launch for a repo the agent has no checkout for', () => {
  it('clones the repo into the clones directory, registers it with T3, and launches in a worktree of the clone', async () => {
    const t = setup()
    const result = await t.commands.run(launchOf('req-1'), t.known)
    expect(result.threadId).toBe('thr-from-t3')
    const clone = join(t.clonesDir, 'acme__alpha')
    expect(existsSync(join(clone, '.git'))).toBe(true)
    expect(t.created.map((c) => c.workspaceRoot)).toEqual([clone])
    const [launched] = t.calls.launch
    expect((launched as { worktreePath?: string }).worktreePath?.startsWith(join(clone, '.worktrees'))).toBe(true)
    expect(existsSync((launched as { worktreePath?: string }).worktreePath ?? '')).toBe(true)
  })

  // Live, 2026-12-23: the registry named a folder the machine did not have, and every start of six subjects failed with `git worktree prune failed: spawn git ENOENT`.
  it('clones the repo when the registry names a checkout folder that does not exist on this machine', async () => {
    const t = setup({ checkout: join(realTmpDir('agent-registry-'), 'never-cloned') })
    const result = await t.commands.run(launchOf('req-1'), t.known)
    expect(result.threadId).toBe('thr-from-t3')
    expect(t.created.map((c) => c.workspaceRoot)).toEqual([join(t.clonesDir, 'acme__alpha')])
  })

  it('names the missing folder when the agent has no clones directory to clone into', async () => {
    const checkout = join(realTmpDir('agent-registry-'), 'never-cloned')
    const t = setup({ checkout, noClones: true })
    const error = await t.commands.run(launchOf('req-1'), t.known).catch((e: unknown) => e)
    expect((error as CommandError).code).toBe('invalid')
    expect((error as CommandError).message).toContain(checkout)
  })

  it('clones once: a second launch for the repo reuses the clone and its T3 project', async () => {
    const t = setup()
    await t.commands.run(launchOf('req-1'), t.known)
    git(join(t.clonesDir, 'acme__alpha', '.worktrees', '7-story-7'), 'checkout', '-q', '--detach')
    await t.commands.run(launchOf('req-2'), t.known)
    expect(t.calls.launch).toHaveLength(2)
    expect(t.created).toHaveLength(1)
  })

  it('answers invalid naming the repo, and leaves no half clone, when the clone fails', async () => {
    const t = setup({ cloneUrl: () => join(realTmpDir('agent-nowhere-'), 'missing.git') })
    const error = await t.commands.run(launchOf('req-1'), t.known).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CommandError)
    expect((error as CommandError).code).toBe('invalid')
    expect((error as CommandError).message).toContain(REPO)
    expect(existsSync(join(t.clonesDir, 'acme__alpha'))).toBe(false)
    expect(t.calls.launch).toEqual([])
  })

  it('still answers invalid "has no checkout" when the agent has no clones directory', async () => {
    const t = setup({ noClones: true })
    const error = await t.commands.run(launchOf('req-1'), t.known).catch((e: unknown) => e)
    expect((error as CommandError).code).toBe('invalid')
    expect((error as CommandError).message).toContain('has no checkout')
  })

  it('keeps two repos with the same name under different owners in different clones', async () => {
    const first = setup()
    const second = setup()
    const two = setup({ cloneUrl: (repo) => (repo === 'org1/docs' ? first.remote : second.remote) })
    await two.commands.run(launchOf('req-1', 'org1/docs'), two.known)
    await two.commands.run(launchOf('req-2', 'org2/docs'), two.known)
    expect(two.created.map((c) => c.workspaceRoot).sort()).toEqual([join(two.clonesDir, 'org1__docs'), join(two.clonesDir, 'org2__docs')])
    expect(git(join(two.clonesDir, 'org1__docs'), 'remote', 'get-url', 'origin')).toBe(first.remote)
    expect(git(join(two.clonesDir, 'org2__docs'), 'remote', 'get-url', 'origin')).toBe(second.remote)
  })

  it('replaces a partial clone it finds (a directory with no repository in it) instead of reusing it', async () => {
    const t = setup()
    const dir = join(t.clonesDir, 'acme__alpha')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'half-written'), 'x')
    await t.commands.run(launchOf('req-1'), t.known)
    expect(existsSync(join(dir, '.git'))).toBe(true)
    expect(existsSync(join(dir, 'half-written'))).toBe(false)
  })

  it('replaces a clone whose origin is another repository, and reuses one whose origin matches', async () => {
    const t = setup()
    const dir = join(t.clonesDir, 'acme__alpha')
    const wrong = realTmpDir('agent-wrong-origin-')
    git(wrong, 'init', '-q', '-b', 'main')
    writeFileSync(join(wrong, 'OTHER.md'), 'other\n')
    git(wrong, 'add', '.')
    git(wrong, 'commit', '-q', '-m', 'other')
    mkdirSync(t.clonesDir, { recursive: true })
    git(t.clonesDir, 'clone', '-q', wrong, dir)
    await t.commands.run(launchOf('req-1'), t.known)
    expect(git(dir, 'remote', 'get-url', 'origin')).toBe(t.remote)
    expect(existsSync(join(dir, 'OTHER.md'))).toBe(false)
  })

  it('clones into a temporary directory and renames it into place, leaving none behind', async () => {
    const t = setup()
    await t.commands.run(launchOf('req-1'), t.known)
    expect(readdirSync(t.clonesDir)).toEqual(['acme__alpha'])
  })
})
