// docketship#2273: the agent's `launch` with `worktree.prepare` and no `baseBranch`, against a real clone whose origin has `main` and `develop`. Ported from the bridge's
// start-worktree.git tests: the new branch starts at origin/develop (also when a local branch is literally named origin/develop), and a worktree folder deleted outside git
// while git still registers it is made again for a thread T3 still lists on it. Git runs in temp dirs; T3 is a fake client.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HubToAgentMessage } from '@docketship/contracts'
import { describe, expect, it } from 'vitest'
import { createT3Commands } from '../../../packages/agent/src/index.js'
import { nodeGitRunner } from '../../../src/producer/common/git.js'
import { git, copyFixture, fixtureTemplate, initBareRepo, type FixtureGit } from '../../helpers/git-fixture.js'
import { realTmpDir } from '../../helpers/tmp.js'
import { fakeClient } from './agent-fixture.js'

const NOW = '2026-11-06T12:00:00.000Z'
const REPO = 'acme/app'
const SUBJECT = 'story:acme/app#7'
const THREAD_ID = `dk.${Buffer.from(SUBJECT).toString('base64url')}.0001`

/** Bare origin with `main` and `develop`, and a project checkout cloned from it, on `main`. */
function buildProjectWithOriginDevelop(dir: string, g: FixtureGit): void {
  const commitWith = (cwd: string, message: string): void => {
    writeFileSync(join(cwd, `${message.replace(/\s+/g, '-')}.txt`), message)
    g(['add', '.'], cwd)
    g(['commit', '-q', '-m', message], cwd)
  }
  const origin = join(dir, 'origin.git')
  initBareRepo(g, origin)
  const seed = join(dir, 'seed')
  mkdirSync(seed, { recursive: true })
  g(['init', '-q', '-b', 'main'], seed)
  g(['config', 'user.email', 'test@example.com'], seed)
  g(['config', 'user.name', 'Test'], seed)
  commitWith(seed, 'seed')
  g(['remote', 'add', 'origin', origin], seed)
  g(['push', '-q', 'origin', 'main'], seed)
  g(['checkout', '-q', '-b', 'develop'], seed)
  commitWith(seed, 'on develop')
  g(['push', '-q', 'origin', 'develop'], seed)
  const root = join(dir, 'project')
  g(['clone', '-q', origin, root], dir)
  g(['config', 'user.email', 'test@example.com'], root)
  g(['config', 'user.name', 'Test'], root)
  g(['checkout', '-q', 'main'], root)
}
const template = fixtureTemplate('agent-launch-origin-develop', buildProjectWithOriginDevelop)

type Launch = Extract<HubToAgentMessage, { kind: 'launch' }>
/** The hub's launch for story 7 when the project sets no baseBranch: the worktree block carries a branch and `prepare`, and no base. */
const launchOf = (): Launch =>
  ({
    v: 1, kind: 'launch', requestId: 'req-1', threadId: THREAD_ID, title: 'Story 7', brief: 'do story 7', modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' },
    worktree: { strategy: 'new', branch: 'story/7-story-7', prepare: { repo: REPO, id: '7', title: 'Story 7', branchPrefix: 'story' } },
    launch: { subjectKey: SUBJECT, kind: 'start' },
  }) as Launch

function setup(listed?: (worktree: string) => Array<{ id: string; projectId: string; worktreePath: string; branch: string | null; archivedAt: null; settledAt: null }>) {
  const dir = realTmpDir('agent-origin-develop-')
  copyFixture(template, dir)
  const checkout = join(dir, 'project')
  const worktree = join(checkout, '.worktrees', '7-story-7')
  const { client: base, calls } = fakeClient('thr-from-t3')
  const client = { ...base, shell: async () => ({ projects: [{ id: 'proj-local', workspaceRoot: checkout }], threads: listed?.(worktree) ?? [] }) } as unknown as Parameters<typeof createT3Commands>[0]['client']
  const commands = createT3Commands({
    client, newId: (() => { let n = 0; return () => `generated-id-${++n}` })(), openThread: async () => {}, environmentId: () => null, warn: () => {},
    worktrees: { git: nodeGitRunner(), checkoutFor: (repo) => (repo === REPO ? checkout : undefined), stateDir: realTmpDir('agent-origin-develop-state-'), now: () => NOW },
  } as Parameters<typeof createT3Commands>[0])
  return { checkout, worktree, calls, commands, known: new Map() }
}

describe('docketship#2273: the agent branches a new worktree from origin/develop', () => {
  it('creates the branch and worktree at origin/develop, not main, and launches into them', async () => {
    const t = setup()
    await t.commands.run(launchOf(), t.known)
    expect(t.calls.launch[0]).toMatchObject({ branch: 'story/7-story-7', worktreePath: t.worktree })
    expect(existsSync(t.worktree)).toBe(true)
    expect(git(t.worktree, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('story/7-story-7')
    expect(git(t.checkout, 'rev-parse', 'story/7-story-7').trim()).toBe(git(t.checkout, 'rev-parse', 'origin/develop').trim())
  })

  it('resolves origin/develop to the remote-tracking ref even when a local branch is literally named origin/develop', async () => {
    const t = setup()
    // A stray local branch whose name collides with the short form of the remote ref, pointing at an older commit.
    git(t.checkout, 'branch', 'origin/develop', 'main')
    await t.commands.run(launchOf(), t.known)
    const branchSha = git(t.checkout, 'rev-parse', 'story/7-story-7').trim()
    expect(branchSha).toBe(git(t.checkout, 'rev-parse', 'refs/remotes/origin/develop').trim())
    expect(branchSha).not.toBe(git(t.checkout, 'rev-parse', 'refs/heads/origin/develop').trim())
  })

  it('makes the worktree again for a thread T3 still lists on it when the folder was deleted but git still registers it (PICKER-43)', async () => {
    const t = setup((worktree) => [{ id: 'thread-dead', projectId: 'proj-local', worktreePath: worktree, branch: null, archivedAt: null, settledAt: null }])
    git(t.checkout, 'branch', 'story/7-story-7', 'origin/develop')
    git(t.checkout, 'worktree', 'add', t.worktree, 'story/7-story-7')
    rmSync(t.worktree, { recursive: true, force: true })
    const result = await t.commands.run(launchOf(), t.known)
    expect(result.threadId).toBe('thr-from-t3')
    expect(t.calls.launch[0]).toMatchObject({ branch: 'story/7-story-7', worktreePath: t.worktree })
    expect(existsSync(t.worktree)).toBe(true)
  })
})
